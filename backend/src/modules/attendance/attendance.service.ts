import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { Employee, Prisma, Workplace, PlannedShift } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { ApiError } from '../../common/api-error'
import { audit, Tx, Workspace } from '../../database/tenant'
import { consumeStart } from './check-in-start'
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

export async function findEligibleCheckInShift(tx: Tx, org: string, emp: string, workplaceId: string, at: Date) {
  return tx.plannedShift.findFirst({
    where: {
      organisationId: org,
      employeeId: emp,
      workplaceId,
      status: 'PLANNED',
      scheduledEndAt: { gt: at },
      scheduledStartAt: { lte: new Date(at.getTime() + 2 * 3600_000) },
    },
    orderBy: { scheduledStartAt: 'asc' },
  })
}

export async function diagnoseNoCheckInShift(
  tx: Tx,
  org: string,
  emp: string,
  workplaceId: string,
  siteDay: Date,
  siteTimezone: string,
  at: Date,
): Promise<{ code: string; windowOpensAt?: Date; windowClosesAt?: Date }> {
  const previousDay = new Date(siteDay.getTime() - 86400_000)
  const nextDay = new Date(siteDay.getTime() + 86400_000)

  const existingSession = await tx.attendanceSession.findFirst({
    where: {
      organisationId: org,
      employeeId: emp,
      OR: [
        { sessionStatus: 'OPEN' },
        { workplaceId, workDate: siteDay },
      ],
    },
    select: { id: true },
  })
  if (existingSession) return { code: 'duplicate_check_in' }

  const nearbyShifts = await tx.plannedShift.findMany({
    where: {
      organisationId: org,
      employeeId: emp,
      workplaceId,
      status: 'PLANNED',
      workDate: { gte: previousDay, lte: nextDay },
    },
    orderBy: { scheduledStartAt: 'asc' },
  })

  if (!nearbyShifts.length) {
    const [activeSchedule] = await tx.$queryRaw<{ id: string }[]>`
      SELECT sa.id
      FROM schedule_assignments sa
      JOIN work_schedules s ON (s.organisation_id, s.id) = (sa.organisation_id, sa.schedule_id)
      WHERE sa.organisation_id = ${org}::uuid
        AND sa.employee_id = ${emp}::uuid
        AND s.status = 'ACTIVE'
        AND EXISTS (SELECT 1 FROM schedule_days sd WHERE sd.organisation_id = s.organisation_id AND sd.schedule_id = s.id AND sd.is_working_day)
        AND (
          ${siteDay}::date BETWEEN sa.effective_from AND COALESCE(sa.effective_to, 'infinity'::date)
          OR ${previousDay}::date BETWEEN sa.effective_from AND COALESCE(sa.effective_to, 'infinity'::date)
        )
      LIMIT 1`
    if (!activeSchedule) return { code: 'missing_schedule_assignment' }
    return { code: 'no_scheduled_shift' }
  }

  const todayUpcoming = nearbyShifts.find(
    s => s.workDate.getTime() === siteDay.getTime() && s.scheduledStartAt.getTime() > at.getTime() + 2 * 3600_000,
  )
  if (todayUpcoming) {
    return {
      code: 'clock_in_window_not_open',
      windowOpensAt: new Date(todayUpcoming.scheduledStartAt.getTime() - 2 * 3600_000),
      windowClosesAt: todayUpcoming.scheduledEndAt,
    }
  }

  const [{ siteMidnight }] = await tx.$queryRaw<{ siteMidnight: Date }[]>`
    SELECT (${siteDay}::date::timestamp AT TIME ZONE ${siteTimezone}) AS "siteMidnight"`

  const todayClosed = nearbyShifts.find(
    s => s.workDate.getTime() === siteDay.getTime() && s.scheduledEndAt <= at,
  )
  const overnightClosedToday = nearbyShifts.find(
    s => s.workDate.getTime() === previousDay.getTime() && s.scheduledEndAt <= at && s.scheduledEndAt >= siteMidnight,
  )
  if (todayClosed || overnightClosedToday) {
    return { code: 'clock_in_window_closed' }
  }

  const nextDayUpcoming = nearbyShifts.find(
    s => s.workDate.getTime() === nextDay.getTime() && s.scheduledStartAt.getTime() <= at.getTime() + 24 * 3600_000,
  )
  if (nextDayUpcoming) {
    return {
      code: 'clock_in_window_not_open',
      windowOpensAt: new Date(nextDayUpcoming.scheduledStartAt.getTime() - 2 * 3600_000),
      windowClosesAt: nextDayUpcoming.scheduledEndAt,
    }
  }

  return { code: 'no_scheduled_shift' }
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
    const [employee] = await tx.$queryRaw<(Pick<Employee, 'id' | 'status' | 'employmentStartDate' | 'employmentEndDate'> & {policy:string; at:Date})[]>`
      SELECT e.id, e.status, e.employment_start_date AS "employmentStartDate", e.employment_end_date AS "employmentEndDate",
        o.attendance_security AS policy, clock_timestamp()::timestamptz(3) AS at
      FROM employees e JOIN organisations o ON o.id=e.organisation_id
      WHERE e.organisation_id=${org}::uuid AND e.membership_id=${c.membershipId}::uuid AND e.status<>'removed'
      FOR UPDATE OF e FOR SHARE OF o`
    if (!employee) throw new ForbiddenException()
    const emp = employee.id
    const at = employee.at
    const proof=input.assertion
    const fingerprint=requestFingerprint(input)
    const previous=await timed('idempotency',()=>tx.attendanceAttempt.findUnique({where:{organisationId_employeeId_clientRequestId:{organisationId:org,employeeId:emp,clientRequestId}},
      select:{requestFingerprint:true,receipt:true}}))
    if(previous) {
      if(previous.requestFingerprint!==fingerprint) throw new ApiError('ATTENDANCE_REQUEST_CONFLICT')
      return previous.receipt
    }
    const checkInStartedAt=action==='CHECK_IN' && sessionId ? await consumeStart(tx,c,emp,sessionId,input,at) : null
    const attemptId=randomUUID()
    let workplace:VerificationSite|null=null,shift:PlannedShift|null=null,distance:number|null=null
    const credentialAudit:{version?:number}={}
    const personalCredential:{id:string|undefined}={id:undefined}
    const persist=async(result:string,receipt:Prisma.InputJsonObject,reason:string|null=null)=>{
      await tx.attendanceAttempt.create({data:{id:attemptId,organisationId:org,employeeId:emp,workplaceId:workplace?.id,plannedShiftId:shift?.id,
        clientRequestId,requestFingerprint:fingerprint,action,method,serverReceivedAt:at,checkInStartedAt,deviceCapturedAt:new Date(location.capturedAt),
        latitude:location.latitude,longitude:location.longitude,accuracyMetres:location.accuracyMetres,distanceMetres:distance,
        configuredRadiusMetres:workplace?.radiusMeters,maxAccuracyMetres:workplace?.maxAccuracyMetres,credentialVersion:credentialAudit.version,
        policyVersion:workplace?.policyVersion,personalCredentialId:personalCredential.id,verificationResult:result,rejectionReason:reason,receipt}})
      return receipt
    }
    const reject=(code:string,result='REJECTED',detail?:string)=>persist(result,{success:false,attemptId,clientRequestId,verificationStatus:result,
      error:{code,message:rejectionMessage(code),...(detail && {detail}),canRetry:!['invalid_workplace_configuration','credential_pending','credential_revoked','device_registration_required','inactive_employee','missing_schedule_assignment'].includes(code),canRequestCorrection:true}},code)
    if (employee.status !== 'active') return reject('inactive_employee')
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
      // Close any expired prior open session before checking for duplicate check-ins.
      await closeMissing(tx,org,emp)
    })
    if(action==='CHECK_IN') {
      shift=await timed('shift_selection',()=>findEligibleCheckInShift(tx,org,emp,site.id,at))
      if (!shift) {
        const diagnosis=await diagnoseNoCheckInShift(tx,org,emp,site.id,site.day,site.timezone,at)
        return reject(diagnosis.code)
      }
    } else if(open && open.workplaceId===site.id && open.shift.scheduledEndAt.getTime()+90*60_000>=at.getTime()) shift=open.shift
    if(!shift) return reject('no_open_check_in')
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
    // Never move a verified arrival outside the selected shift's eligibility window.
    const effectiveAt=checkInStartedAt && checkInStartedAt.getTime()>=shift.scheduledStartAt.getTime()-2*3600_000
      ? checkInStartedAt : at
    const session=action==='CHECK_IN'?await tx.attendanceSession.create({data:{...scope,workDate:shift.workDate,
      checkInAt:effectiveAt,checkInMethod:method,sessionStatus:'OPEN',...arrival(effectiveAt,shift.scheduledStartAt,shift.graceMinutes)}})
      :await tx.attendanceSession.update({where:{id:open!.id,sessionStatus:'OPEN'},data:{checkOutAt:at,checkOutMethod:method,sessionStatus:'COMPLETED',
        ...departure(at,open!.checkInAt,shift.scheduledEndAt),recordVersion:{increment:1}}})
    const receipt=await persist('ACCEPTED',{success:true,data:{attemptId,attendanceId:session.id,action,
      verificationStatus:'ACCEPTED',method,distanceMetres:distance,workplace:{name:site.name},timezone:shift.timezone,
      attendanceStatus:session.arrivalStatus,record:record(shift,session,at)}})
    await tx.attendanceEvent.create({data:{...scope,attendanceAttemptId:attemptId,eventType:action,occurredAt:effectiveAt,verificationMethod:method,actorUserId:c.userId}})
    const kind=action==='CHECK_IN'?'attendance.checked_in':'attendance.checked_out'
    await audit(tx,c,kind,session.id)
    await tx.outboxEvent.createMany({data:[kind,...(action==='CHECK_IN' && session.arrivalStatus==='LATE'?['attendance.late']:[])].map(kind=>({
      organisationId:org,kind,resourceId:session.id,recipientId:c.membershipId,workplaceId:site.id}))})
    return receipt
  }
}

export function rejectionMessage(code:string) {
  const messages:Record<string,string>={
    attendance_verification_failed:'Personal attendance verification failed.',
    credential_pending:'Your attendance credential is awaiting approval.',
    credential_revoked:'Your attendance credential has been revoked.',
    device_registration_required:'Register and obtain employer approval for an attendance device before clocking in.',
    inactive_employee:'Your employee profile is inactive in this organisation.',
    missing_schedule_assignment:'No work schedule is assigned to your profile.',
    no_scheduled_shift:'You have no scheduled shift for this period.',
    clock_in_window_not_open:'Your clock-in window is not open yet.',
    clock_in_window_closed:'The clock-in window for this shift has closed.',
    invalid_qr:'The workplace QR code was not recognised.',invalid_pin:'The workplace PIN was not accepted.',
    workplace_not_assigned:'This workplace is not assigned.', employment_inactive:'Employment is inactive for this work date.',
    no_eligible_shift:'No eligible shift was found.',no_open_check_in:'No eligible open check-in was found.',
    rate_limited:'Too many attempts. Try again later.',stale_location:'Capture a fresh location.',
    outside_boundary:'The captured location is outside the workplace.',low_accuracy:'A more precise location is required.',
    invalid_workplace_configuration:'The workplace configuration requires employer review.',duplicate_check_in:'Check-in already exists.',
  }
  return messages[code] ?? 'Attendance could not be verified.'
}
