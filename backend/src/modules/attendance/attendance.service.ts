import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { Employee, Prisma, Workplace, PlannedShift } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { audit, Tx, Workspace } from '../../database/tenant'
import { requestFingerprint } from './attendance-payload'
import { freshCapture, validWorkplaceBoundary } from '../../common/location'
import { generateShifts } from '../schedules/shifts'
import { credentialRejection, resolveWorkplace, workplaceExists } from './credentials'
import { effective } from '../workforce/workforcescope'
import { timed } from '../../common/timing'
import { AttemptInput } from './attempt.dto'
import { arrival, departure, geofence } from './policy'
import { record } from './records'
import { verifyAttendance } from './personal-credentials'

type VerificationSite = Pick<Workplace, 'id' | 'name' | 'timezone' | 'latitude' | 'longitude' |
  'radiusMeters' | 'maxAccuracyMetres' | 'policyVersion'>

export async function closeMissing(tx:Tx,org:string,employee:string|null=null) {
  await tx.$executeRaw`WITH expired AS (
    UPDATE attendance_sessions a SET session_status='INCOMPLETE',record_version=record_version+1,updated_at=now()
    FROM planned_shifts p WHERE p.id=a.planned_shift_id AND p.organisation_id=a.organisation_id AND a.organisation_id=${org}::uuid
    AND a.session_status='OPEN' AND p.scheduled_end_at+interval '90 minutes'<now()
    AND (${employee}::uuid IS NULL OR a.employee_id=${employee}::uuid)
    RETURNING a.id,a.organisation_id,a.workplace_id)
    INSERT INTO outbox_events(organisation_id,kind,resource_id,workplace_id)
    SELECT organisation_id,'attendance.missing_checkout',id,workplace_id FROM expired ON CONFLICT DO NOTHING`
}
export async function self(tx:Tx,c:Workspace) {
  const e=await tx.employee.findFirst({where:{organisationId:c.organisationId,membershipId:c.membershipId,status:'active'}})
  if (!e) throw new ForbiddenException()
  return e
}

async function lockOpenSession(tx: Tx, organisationId: string, employeeId: string) {
  // Reconciliation can close a session independently of the employee row lock.
  const [open] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM attendance_sessions
    WHERE organisation_id=${organisationId}::uuid AND employee_id=${employeeId}::uuid AND session_status='OPEN'
    FOR UPDATE`
  if (!open) return null
  return tx.attendanceSession.findUniqueOrThrow({ where: { id: open.id }, include: { shift: true } })
}
@Injectable()
export class Attendance {
  async receipt(tx:Tx,c:Workspace,id:string,byRequest:boolean) {
    const employee=await self(tx,c)
    const attempt=await tx.attendanceAttempt.findFirst({where:{organisationId:c.organisationId,employeeId:employee.id,
      ...(byRequest?{clientRequestId:id}:{id})},select:{receipt:true}})
    if (!attempt) throw new NotFoundException()
    return attempt.receipt
  }
  async submit(tx:Tx,c:Workspace,input:AttemptInput,sessionId?:string) {
    const {action,credential,clientRequestId,location}=input
    if (credential.method==='QR' ? credential.pin!==undefined || credential.workplaceId!==undefined : credential.token!==undefined) throw new BadRequestException()
    const org=c.organisationId, method=credential.method
    // One locked statement supplies the employee, the policy and the database
    // instant used for every subsequent decision and receipt.
    const [employee] = await tx.$queryRaw<(Pick<Employee, 'id' | 'employmentStartDate' | 'employmentEndDate'> & {policy:string; at:Date})[]>`
      SELECT e.id, e.employment_start_date AS "employmentStartDate", e.employment_end_date AS "employmentEndDate",
        o.attendance_security AS policy, clock_timestamp()::timestamptz(3) AS at
      FROM employees e JOIN organisations o ON o.id=e.organisation_id
      WHERE e.organisation_id=${org}::uuid AND e.membership_id=${c.membershipId}::uuid AND e.status='active'
      FOR UPDATE OF e FOR SHARE OF o`
    if (!employee) throw new ForbiddenException()
    const emp = employee.id
    const at = employee.at
    const proof=input.assertion
    const fingerprint=requestFingerprint(input)
    const previous=await timed('idempotency',()=>tx.attendanceAttempt.findUnique({where:{organisationId_employeeId_clientRequestId:{organisationId:org,employeeId:emp,clientRequestId}},
      select:{requestFingerprint:true,receipt:true}}))
    if(previous) {
      if(previous.requestFingerprint!==fingerprint) throw new ConflictException()
      return previous.receipt
    }
    const attemptId=randomUUID()
    let workplace:VerificationSite|null=null,shift:PlannedShift|null=null,distance:number|null=null
    const credentialAudit:{version?:number}={}
    const personalCredential:{id:string|undefined}={id:undefined}
    const persist=async(result:string,receipt:Prisma.InputJsonObject,reason:string|null=null)=>{
      await tx.attendanceAttempt.create({data:{id:attemptId,organisationId:org,employeeId:emp,workplaceId:workplace?.id,plannedShiftId:shift?.id,
        clientRequestId,requestFingerprint:fingerprint,action,method,serverReceivedAt:at,deviceCapturedAt:new Date(location.capturedAt),
        latitude:location.latitude,longitude:location.longitude,accuracyMetres:location.accuracyMetres,distanceMetres:distance,
        configuredRadiusMetres:workplace?.radiusMeters,maxAccuracyMetres:workplace?.maxAccuracyMetres,credentialVersion:credentialAudit.version,
        policyVersion:workplace?.policyVersion,personalCredentialId:personalCredential.id,verificationResult:result,rejectionReason:reason,receipt}})
      return receipt
    }
    const reject=(code:string,result='REJECTED',detail?:string)=>persist(result,{success:false,attemptId,clientRequestId,verificationStatus:result,
      error:{code,message:rejectionMessage(code),...(detail && {detail}),canRetry:!['invalid_workplace_configuration','credential_pending','credential_revoked'].includes(code),canRequestCorrection:true}},code)
    // The open check-in is locked before the site read: reconciliation closes
    // stale sessions independently of the employee row lock.
    const open=action==='CHECK_OUT' ? await timed('open_session_lock',()=>lockOpenSession(tx,org,emp)) : null
    // One locked statement resolves QR/PIN credential, site policy and current
    // assignment. Rotation and relocation cannot race a verified receipt.
    const site=await timed('workplace_resolution',()=>resolveWorkplace(tx,org,emp,credential,at))
    if(!site) {
      if (credential.method==='PIN' && await workplaceExists(tx,org,credential.workplaceId!)) return reject('invalid_workplace_configuration','REVIEW_REQUIRED')
      return reject(credential.method==='QR'?'invalid_qr':'workplace_not_assigned')
    }
    workplace=site
    const assignedDay=action==='CHECK_OUT' && open?open.workDate:site.day
    const assigned=assignedDay.getTime()===site.day.getTime() ? site.assigned : !!(await timed('assignment',()=>
      tx.employeeWorkplace.findFirst({where:{organisationId:org,employeeId:emp,workplaceId:site.id,...effective(assignedDay)},select:{id:true}})))
    if (!assigned) return reject('workplace_not_assigned')
    if(employee.employmentStartDate>assignedDay || (employee.employmentEndDate && employee.employmentEndDate<assignedDay)) return reject('employment_inactive')
    credentialAudit.version=site.credentialVersion
    // A WebAuthn assertion was issued only after QR/PIN validation and is bound
    // to this exact credential and location, so re-running the PIN hash would
    // duplicate work and further password-guessing counters. Optional-policy
    // attempts without an assertion still validate the credential here.
    let personal:{id?:string;error?:string;detail?:string}={}
    personal=await timed('webauthn',()=>verifyAttendance(tx,c,emp,sessionId,input,proof,employee.policy,site.id))
    if (!proof && !personal.error) {
      const rejectedCredential=await timed('workplace_credential',()=>credentialRejection(tx,org,emp,credential,
        {credentialVersion:site.credentialVersion,qrTokenDigest:site.qrTokenDigest,pinHash:site.pinHash},at))
      if(rejectedCredential) return reject(rejectedCredential)
    }
    if(personal.error) {
      const receipt=await reject(personal.error,'REJECTED',personal.detail)
      await audit(tx,c,`credential.clock_denied.${personal.detail ?? personal.error}`,attemptId)
      const count=await tx.attendanceAttempt.count({where:{organisationId:org,employeeId:emp,rejectionReason:personal.error,
        serverReceivedAt:{gte:new Date(at.toISOString().slice(0,10)+'T00:00:00Z')}}})
      if (count===(personal.error==='credential_revoked'?1:3)) {
        await tx.outboxEvent.create({data:{organisationId:org,kind:'credential.attendance_review_requested',resourceId:attemptId}})
      }
      return receipt
    }
    personalCredential.id=personal.id
    await timed('shift_materialisation',async()=>{
      await generateShifts(tx,org,emp)
      // Stale open sessions can only affect a check-out. Check-in already has
      // its own duplicate guard and does not need the reconciliation update.
      if (action==='CHECK_OUT') await closeMissing(tx,org,emp)
    })
    if(action==='CHECK_IN') {
      shift=await timed('shift_selection',()=>tx.plannedShift.findFirst({where:{organisationId:org,employeeId:emp,workplaceId:site.id,status:'PLANNED',
        scheduledEndAt:{gt:at},scheduledStartAt:{lte:new Date(at.getTime()+2*3600_000)}},orderBy:{scheduledStartAt:'asc'}}))
    } else if(open && open.workplaceId===site.id && open.shift.scheduledEndAt.getTime()+90*60_000>=at.getTime()) shift=open.shift
    if(!shift) return reject(action==='CHECK_OUT'?'no_open_check_in':'no_eligible_shift')
    if(!validWorkplaceBoundary(site)) return reject('invalid_workplace_configuration','REVIEW_REQUIRED')
    if(!freshCapture(location.capturedAt,at)) return reject('stale_location','REVIEW_REQUIRED')
    const [geo]=await timed('postgis_distance',()=>tx.$queryRaw<{distance:number}[]>`SELECT ST_Distance(
      ST_SetSRID(ST_MakePoint(${location.longitude},${location.latitude}),4326)::geography,
      ST_SetSRID(ST_MakePoint(${site.longitude},${site.latitude}),4326)::geography) AS distance`)
    distance=geo.distance
    const decision=geofence(distance,location.accuracyMetres,site.radiusMeters,site.maxAccuracyMetres)
    if(decision.status!=='ACCEPTED') return reject(decision.code,decision.status,decision.detail)
    const scope={organisationId:org,employeeId:emp,workplaceId:site.id,plannedShiftId:shift.id}
    if(action==='CHECK_IN' && await tx.attendanceSession.findFirst({where:{organisationId:org,employeeId:emp,OR:[{plannedShiftId:shift.id},{sessionStatus:'OPEN'}]}})) return reject('duplicate_check_in')
    const session=action==='CHECK_IN'?await tx.attendanceSession.create({data:{...scope,workDate:shift.workDate,
      checkInAt:at,checkInMethod:method,sessionStatus:'OPEN',...arrival(at,shift.scheduledStartAt,shift.graceMinutes)}})
      :await tx.attendanceSession.update({where:{id:open!.id,sessionStatus:'OPEN'},data:{checkOutAt:at,checkOutMethod:method,sessionStatus:'COMPLETED',
        ...departure(at,open!.checkInAt,shift.scheduledEndAt),recordVersion:{increment:1}}})
    const receipt=await persist('ACCEPTED',{success:true,data:{attemptId,attendanceId:session.id,action,
      verificationStatus:'ACCEPTED',method,distanceMetres:distance,workplace:{name:site.name},timezone:shift.timezone,
      attendanceStatus:session.arrivalStatus,record:record(shift,session,at)}})
    await tx.attendanceEvent.create({data:{...scope,attendanceAttemptId:attemptId,eventType:action,occurredAt:at,verificationMethod:method,actorUserId:c.userId}})
    const kind=action==='CHECK_IN'?'attendance.checked_in':'attendance.checked_out'
    await audit(tx,c,kind,session.id)
    await tx.outboxEvent.createMany({data:[kind,...(action==='CHECK_IN' && session.arrivalStatus==='LATE'?['attendance.late']:[])].map(kind=>({
      organisationId:org,kind,resourceId:session.id,recipientId:c.membershipId,workplaceId:site.id}))})
    return receipt
  }
}

function rejectionMessage(code:string) {
  const messages:Record<string,string>={
    attendance_verification_failed:'Personal attendance verification failed.',
    credential_pending:'Your attendance credential is awaiting approval.',
    credential_revoked:'Your attendance credential has been revoked.',
    invalid_qr:'The workplace QR code was not recognised.',invalid_pin:'The workplace PIN was not accepted.',
    workplace_not_assigned:'This workplace is not assigned.', employment_inactive:'Employment is inactive for this work date.',
    no_eligible_shift:'No eligible shift was found.',no_open_check_in:'No eligible open check-in was found.',
    rate_limited:'Too many attempts. Try again later.',stale_location:'Capture a fresh location.',
    outside_boundary:'The captured location is outside the workplace.',low_accuracy:'A more precise location is required.',
    invalid_workplace_configuration:'The workplace configuration requires employer review.',duplicate_check_in:'Check-in already exists.',
  }
  return messages[code] ?? 'Attendance could not be verified.'
}
