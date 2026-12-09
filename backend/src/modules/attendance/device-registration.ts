import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { ApiError } from '../../common/api-error'
import { digest } from '../../common/secrets'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { effective, localDate, workplaceScope } from '../workforce/workforcescope'

export async function reviewScope(tx:Tx,c:Workspace) {
  if (c.role==='OWNER') return {}
  requireRole(c,'SUPERVISOR')
  const member=await tx.membership.findUniqueOrThrow({where:{id:c.membershipId},select:{manageAttendanceCredentials:true}})
  if (!member.manageAttendanceCredentials) throw new ForbiddenException()
  const assignments=await tx.employeeWorkplace.findMany({where:{organisationId:c.organisationId,
    ...effective(await localDate(tx,c)),workplace:await workplaceScope(tx,c)},select:{employeeId:true}})
  return {employeeId:{in:assignments.map(a=>a.employeeId)}}
}

export async function lockEmployee(tx:Tx,c:Workspace,id:string) {
  const [employee]=await tx.$queryRaw<{membershipId:string|null;replacementRequestedAt:Date|null;status:string;email:string|null}[]>`
    SELECT membership_id AS "membershipId",replacement_requested_at AS "replacementRequestedAt",status,email
    FROM employees WHERE organisation_id=${c.organisationId}::uuid AND id=${id}::uuid AND status<>'removed' FOR UPDATE`
  if (!employee) throw new NotFoundException()
  return employee
}

export async function supervisedEmployee(tx:Tx,c:Workspace,id:string) {
  const employee=await lockEmployee(tx,c,id)
  const scope=await reviewScope(tx,c)
  if (employee.membershipId===c.membershipId || (scope.employeeId && !scope.employeeId.in.includes(id))) {
    throw new ForbiddenException()
  }
  return employee
}

// Caller holds the employee lock. Also retire a consumed invitation: its ceremony
// or pending key must not survive cancellation or the issue of a newer code.
export async function cancelRegistration(tx:Tx,c:Workspace,employeeId:string) {
  const scope={organisationId:c.organisationId,employeeId}
  await tx.deviceRegistration.updateMany({where:{...scope,cancelledAt:null},data:{cancelledAt:new Date(),codeHash:null}})
  await tx.attendanceChallenge.deleteMany({where:{...scope,action:'REGISTER'}})
  const pending=await tx.personalCredential.findMany({where:{...scope,status:'pending'},select:{id:true}})
  for (const key of pending) {
    await tx.personalCredential.update({where:{id:key.id},data:{status:'rejected'},select:{id:true}})
    await audit(tx,c,'credential.rejected_on_cancellation',key.id)
  }
}

export async function generateRegistration(tx:Tx,c:Workspace,employeeId:string,identityVerified:boolean,replaceExisting=false) {
  if (identityVerified!==true) throw new BadRequestException()
  const employee=await supervisedEmployee(tx,c,employeeId)
  const invited=employee.status==='invited' && !employee.membershipId
  if (invited && employee.email && await tx.user.findFirst({where:{id:c.userId,email:employee.email},select:{id:true}})) throw new ForbiddenException()
  if (!invited && (!employee.membershipId || employee.status!=='active')) throw new ForbiddenException()
  const scope={organisationId:c.organisationId,employeeId}
  const prior=await tx.personalCredential.findFirst({where:{...scope,status:{in:['approved','revoked']}},select:{id:true}})
  if (replaceExisting) {
    if (!prior) throw new ApiError('CREDENTIAL_STATE_CONFLICT')
    await audit(tx,c,'credential.replacement_initiated_by_employer',employeeId)
  } else if (prior && !employee.replacementRequestedAt) throw new ApiError('REPLACEMENT_REQUEST_REQUIRED')
  await cancelRegistration(tx,c,employeeId)
  const registrationCode=randomBytes(16).toString('base64url')
  const expiresAt=new Date(Date.now()+300_000)
  const grant=await tx.deviceRegistration.create({data:{...scope,issuedBy:c.membershipId,codeHash:digest(registrationCode),expiresAt}})
  await audit(tx,c,'credential.identity_physically_verified',grant.id)
  return {registrationCode,expiresAt}
}

export async function requestReplacement(tx:Tx,c:Workspace,employeeId:string) {
  await lockEmployee(tx,c,employeeId)
  const prior=await tx.personalCredential.findFirst({where:{organisationId:c.organisationId,employeeId,status:{in:['approved','revoked']}},select:{id:true}})
  if (!prior) throw new ApiError('CREDENTIAL_STATE_CONFLICT')
  await tx.employee.update({where:{id:employeeId},data:{replacementRequestedAt:new Date()},select:{id:true}})
  const entry=await tx.auditLog.create({data:{organisationId:c.organisationId,actorUserId:c.userId,action:'credential.replacement_requested',resourceId:employeeId}})
  await tx.outboxEvent.create({data:{organisationId:c.organisationId,kind:'credential.replacement_requested',resourceId:entry.id}})
}
