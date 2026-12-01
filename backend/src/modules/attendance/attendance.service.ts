import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { Prisma, Workplace, PlannedShift, WorkplaceCredential } from '@prisma/client'
import { randomUUID, createHmac } from 'node:crypto'
import * as argon from 'argon2'
import { audit, Tx, Workspace } from '../../database/tenant'
import { digest, secretKey } from '../../common/secrets'
import { generateShifts } from '../schedules/shifts'
import { pepperPin } from '../workforce/workplaces.service'
import { effective } from '../workforce/workforcescope'
import { AttemptInput } from './attempt.dto'
import { arrival, departure, geofence } from './policy'
import { record } from './records'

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
@Injectable()
export class Attendance {
  async receipt(tx:Tx,c:Workspace,id:string,byRequest:boolean) {
    const employee=await self(tx,c)
    const attempt=await tx.attendanceAttempt.findFirst({where:{organisationId:c.organisationId,employeeId:employee.id,
      ...(byRequest?{clientRequestId:id}:{id})},select:{receipt:true}})
    if (!attempt) throw new NotFoundException()
    return attempt.receipt
  }
  async submit(tx:Tx,c:Workspace,input:AttemptInput) {
    const {action,credential,clientRequestId,location}=input
    if (credential.method==='QR' ? credential.pin!==undefined || credential.workplaceId!==undefined : credential.token!==undefined) throw new BadRequestException()
    const employee=await self(tx,c)
    const org=c.organisationId, emp=employee.id, method=credential.method
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${emp}::uuid AND organisation_id=${org}::uuid FOR UPDATE`
    const fingerprint=createHmac('sha256',secretKey()).update(JSON.stringify([action,method,credential.token,credential.pin,credential.workplaceId,
      location.latitude,location.longitude,location.accuracyMetres,new Date(location.capturedAt).toISOString()])).digest('hex')
    const previous=await tx.attendanceAttempt.findUnique({where:{organisationId_employeeId_clientRequestId:{organisationId:org,employeeId:emp,clientRequestId}}})
    if(previous) {
      if(previous.requestFingerprint!==fingerprint) throw new ConflictException()
      return previous.receipt
    }
    const [{at}]=await tx.$queryRaw<{at:Date}[]>`SELECT clock_timestamp()::timestamptz(3) AS at`
    const attemptId=randomUUID()
    let workplace:Workplace|null=null, cred:WorkplaceCredential|null=null,shift:PlannedShift|null=null,distance:number|null=null
    const persist=async(result:string,receipt:Prisma.InputJsonObject,reason:string|null=null)=>{
      await tx.attendanceAttempt.create({data:{id:attemptId,organisationId:org,employeeId:emp,workplaceId:workplace?.id,plannedShiftId:shift?.id,
        clientRequestId,requestFingerprint:fingerprint,action,method,serverReceivedAt:at,deviceCapturedAt:new Date(location.capturedAt),
        latitude:location.latitude,longitude:location.longitude,accuracyMetres:location.accuracyMetres,distanceMetres:distance,
        configuredRadiusMetres:workplace?.radiusMeters,maxAccuracyMetres:workplace?.maxAccuracyMetres,credentialVersion:cred?.credentialVersion,
        policyVersion:workplace?.policyVersion,verificationResult:result,rejectionReason:reason,receipt}})
      return receipt
    }
    const reject=(code:string,result='REJECTED')=>persist(result,{success:false,attemptId,verificationStatus:result,
      error:{code,canRetry:true,canRequestCorrection:true}},code)
    // Lock the site before reading its policy or active credential: rotation and
    // relocation cannot race a verified receipt. PIN lookup never searches a directory.
    const siteId=method==='PIN'?credential.workplaceId:(await tx.workplaceCredential.findFirst({where:{organisationId:org,
      qrTokenDigest:digest(credential.token!),status:'ACTIVE'},select:{workplaceId:true}}))?.workplaceId
    if(!siteId) return reject('invalid_qr')
    await tx.$queryRaw`SELECT id FROM workplaces WHERE id=${siteId}::uuid AND organisation_id=${org}::uuid FOR SHARE`
    const site=await tx.workplace.findFirst({where:{id:siteId,organisationId:org,status:'active'}})
    if(!site) return reject('workplace_not_assigned')
    workplace=site
    const day=new Date(at.toLocaleDateString('en-CA',{timeZone:site.timezone})+'T00:00:00Z')
    const open=await tx.attendanceSession.findFirst({where:{organisationId:org,employeeId:emp,sessionStatus:'OPEN'},include:{shift:true}})
    const assignedDay=action==='CHECK_OUT' && open?open.workDate:day
    if (!await tx.employeeWorkplace.findFirst({where:{organisationId:org,employeeId:emp,workplaceId:site.id,...effective(assignedDay)}})) return reject('workplace_not_assigned')
    if(employee.employmentStartDate>assignedDay || (employee.employmentEndDate && employee.employmentEndDate<assignedDay)) return reject('employment_inactive')
    cred=await tx.workplaceCredential.findFirstOrThrow({where:{organisationId:org,workplaceId:site.id,status:'ACTIVE'}})
    if(method==='PIN') {
      const key=digest(`attendance-pin:${org}:${emp}`)
      const limited=await tx.rateLimitCounter.findUnique({where:{key}})
      if(limited && limited.expiresAt>at && limited.hits>=8) return reject('rate_limited')
      if(!await argon.verify(cred.pinHash,pepperPin(credential.pin!))) {
        const initial={hits:1,expiresAt:new Date(at.getTime()+900_000)}
        await tx.rateLimitCounter.upsert({where:{key},create:{key,...initial},update:limited && limited.expiresAt>at?{hits:{increment:1}}:initial})
        return reject('invalid_pin')
      }
    } else if(cred.qrTokenDigest!==digest(credential.token!)) return reject('invalid_qr')
    await generateShifts(tx,org,emp)
    await closeMissing(tx,org,emp)
    if(action==='CHECK_IN') {
      shift=await tx.plannedShift.findFirst({where:{organisationId:org,employeeId:emp,workplaceId:site.id,status:'PLANNED',
        scheduledEndAt:{gt:at},scheduledStartAt:{lte:new Date(at.getTime()+2*3600_000)}},orderBy:{scheduledStartAt:'asc'}})
    } else if(open && open.workplaceId===site.id && open.shift.scheduledEndAt.getTime()+90*60_000>=at.getTime()) shift=open.shift
    if(!shift) return reject(action==='CHECK_OUT'?'no_open_check_in':'no_eligible_shift')
    const age=at.getTime()-Date.parse(location.capturedAt)
    if(age>120_000 || age < -30_000) return reject('stale_location','REVIEW_REQUIRED')
    const [geo]=await tx.$queryRaw<{distance:number}[]>`SELECT ST_Distance(
      ST_SetSRID(ST_MakePoint(${location.longitude},${location.latitude}),4326)::geography,
      ST_SetSRID(ST_MakePoint(${site.longitude},${site.latitude}),4326)::geography) AS distance`
    distance=geo.distance
    const decision=geofence(distance,location.accuracyMetres,site.radiusMeters,site.maxAccuracyMetres)
    if(decision!=='ACCEPTED') return reject(decision==='REJECTED'?'outside_boundary':'low_accuracy',decision)
    const scope={organisationId:org,employeeId:emp,workplaceId:site.id,plannedShiftId:shift.id}
    if(action==='CHECK_IN' && await tx.attendanceSession.findFirst({where:{organisationId:org,employeeId:emp,OR:[{plannedShiftId:shift.id},{sessionStatus:'OPEN'}]}})) return reject('duplicate_check_in')
    const session=action==='CHECK_IN'?await tx.attendanceSession.create({data:{...scope,workDate:shift.workDate,
      checkInAt:at,checkInMethod:method,sessionStatus:'OPEN',...arrival(at,shift.scheduledStartAt,shift.graceMinutes)}})
      :await tx.attendanceSession.update({where:{id:open!.id,sessionStatus:'OPEN'},data:{checkOutAt:at,checkOutMethod:method,sessionStatus:'COMPLETED',
        ...departure(at,open!.checkInAt,shift.scheduledEndAt),recordVersion:{increment:1}}})
    const receipt=await persist('ACCEPTED',{success:true,data:{attemptId,attendanceId:session.id,action,
      verificationStatus:'ACCEPTED',method,distanceMetres:distance,workplace:{name:site.name},timezone:shift.timezone,
      attendanceStatus:session.arrivalStatus,record:record(shift,session)}})
    await tx.attendanceEvent.create({data:{...scope,attendanceAttemptId:attemptId,eventType:action,occurredAt:at,verificationMethod:method,actorUserId:c.userId}})
    const kind=action==='CHECK_IN'?'attendance.checked_in':'attendance.checked_out'
    await audit(tx,c,kind,session.id)
    await tx.outboxEvent.createMany({data:[kind,...(action==='CHECK_IN' && session.arrivalStatus==='LATE'?['attendance.late']:[])].map(kind=>({
      organisationId:org,kind,resourceId:session.id,recipientId:c.membershipId,workplaceId:site.id}))})
    return receipt
  }
}
