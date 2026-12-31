import { BadRequestException, ForbiddenException } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { ApiError } from '../../common/api-error'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { digest } from '../../common/secrets'
import { freshCapture } from '../../common/location'
import type { AssertionInput, CredentialDecision, RegistrationInput } from './personal-credential.dto'
import type { AssertionRequest } from './attempt.dto'
import { lockEmployee, supervisedEmployee } from './device-registration'
import { attendanceBinding } from './attendance-payload'
import { credentialRejection, resolveWorkplace } from './credentials'
import { effective } from '../workforce/workforcescope'
import { timed } from '../../common/timing'

import { automaticGrant, notifyOwners } from './onboarding'

export const statusFields={id:true,attendanceDeviceId:true,organisationId:true,employeeId:true,createdAt:true,status:true,backupEligible:true,backedUp:true,
  approvedAt:true,approvedBy:true,revokedAt:true,revocationReason:true,lastVerifiedAt:true} as const
const timeout=90_000
function relyingParty() {
  const expectedOrigin=process.env.APP_ORIGIN!
  return {expectedOrigin,expectedRPID:new URL(expectedOrigin).hostname,requireUserVerification:true}
}
const descriptor=(c:{credentialId:string})=>({type:'public-key',id:c.credentialId})

async function recentLogin(tx:Tx,c:Workspace,sessionId:string) {
  const session=await tx.session.findFirst({where:{id:sessionId,userId:c.userId,audience:'ordinary',revokedAt:null,
    expiresAt:{gt:new Date()},createdAt:{gte:new Date(Date.now()-5*60_000)}},select:{id:true}})
  if (!session) throw new ApiError('RECENT_LOGIN_REQUIRED')
}
async function issue(tx:Tx,c:Workspace,employeeId:string,sessionId:string,action:string,clientRequestId:string|null,binding:string) {
  const scope={organisationId:c.organisationId,employeeId,action}
  const data={sessionId,clientRequestId,binding,challenge:randomBytes(32).toString('base64url'),expiresAt:new Date(Date.now()+timeout)}
  await tx.attendanceChallenge.upsert({where:{organisationId_employeeId_action:scope},create:{...scope,...data},update:data})
  return data.challenge
}
async function consume(tx:Tx,c:Workspace,employeeId:string,sessionId:string,action:string,requestId:string|null) {
  const [row]=await tx.$queryRaw<{challenge:string;binding:string}[]>`DELETE FROM attendance_challenges
    WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${employeeId}::uuid AND action=${action}
      AND session_id=${sessionId}::uuid AND client_request_id IS NOT DISTINCT FROM ${requestId}::uuid
      AND expires_at>clock_timestamp() AND binding IS NOT NULL RETURNING challenge,binding`
  return row
}
export async function registrationOptions(tx:Tx,c:Workspace,e:{id:string;email:string|null;employeeCode:string;fullName:string},sessionId:string,code:string|null) {
  const employee=await lockEmployee(tx,c,e.id)
  if (employee.membershipId!==c.membershipId || employee.status!=='active') throw new ForbiddenException()
  await recentLogin(tx,c,sessionId)
  const grant=code===null ? await automaticGrant(tx,c,e.id) : (await tx.$queryRaw<{id:string}[]>`UPDATE device_registrations SET consumed_at=clock_timestamp(),code_hash=NULL
    WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${e.id}::uuid AND code_hash=${digest(code)}
      AND cancelled_at IS NULL AND consumed_at IS NULL AND expires_at>clock_timestamp() RETURNING id`)[0]
  if (!grant) throw new ApiError('INVALID_REGISTRATION_CODE')
  const keys=await tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId:e.id},select:{credentialId:true}})
  return {challenge:await issue(tx,c,e.id,sessionId,'REGISTER',null,grant.id),timeout,rp:{id:relyingParty().expectedRPID,name:'Nthawi'},
    user:{id:Buffer.from(e.id).toString('base64url'),name:e.email ?? e.employeeCode,displayName:e.fullName},
    pubKeyCredParams:[{type:'public-key',alg:-7}],attestation:'none',hints:['client-device'],authenticatorSelection:{userVerification:'required'},excludeCredentials:keys.map(descriptor)}
}
export async function registerCredential(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:RegistrationInput) {
  const employee=await lockEmployee(tx,c,employeeId)
  if (employee.membershipId!==c.membershipId || employee.status!=='active') throw new ForbiddenException()
  await recentLogin(tx,c,sessionId)
  const row=await consume(tx,c,employeeId,sessionId,'REGISTER',null)
  if (!row) return new ApiError('REGISTRATION_CHALLENGE_INVALID')
  let verification
  try {
    verification=await verifyRegistrationResponse({...relyingParty(),expectedChallenge:row.challenge,supportedAlgorithmIDs:[-7],
      response:{id:input.id,rawId:input.id,type:'public-key',clientExtensionResults:{},
        response:{clientDataJSON:input.clientDataJSON,attestationObject:input.attestationObject}}})
  } catch { return new ApiError('INVALID_REGISTRATION_RESPONSE') }
  if (!verification.verified) return new ApiError('INVALID_REGISTRATION_RESPONSE')
  const {credential,credentialDeviceType,credentialBackedUp}=verification.registrationInfo
  if (credential.id!==input.id) return new ApiError('INVALID_REGISTRATION_RESPONSE')
  const policy=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true}})
  const grant = await tx.deviceRegistration.findFirst({where:{id:row.binding,organisationId:c.organisationId,employeeId,cancelledAt:null}})
  if (!grant) return new ApiError('REGISTRATION_CHALLENGE_INVALID')
  if (grant.automatic && (grant.issuedBy!==c.membershipId || grant.expiresAt<=new Date() ||
    (await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})).registrationMode!=='automatic')) {
    return new ApiError('SUPERVISED_REGISTRATION_REQUIRED')
  }
  const backupEligible=credentialDeviceType==='multiDevice'
  if (policy.attendanceSecurity==='required_non_backup' && backupEligible) return new ApiError('BACKUP_ELIGIBLE_CREDENTIAL')
  const inserted=await tx.personalCredential.createMany({skipDuplicates:true,data:{organisationId:c.organisationId,employeeId,
    registrationId:row.binding,credentialId:credential.id,publicKey:credential.publicKey,counter:credential.counter,backupEligible,backedUp:credentialBackedUp}})
  if (!inserted.count) return new ApiError('INVALID_REGISTRATION_RESPONSE')
  const key=await tx.personalCredential.findUniqueOrThrow({where:{registrationId:row.binding},select:statusFields})
  await audit(tx,c,'credential.enrolled_pending',key.id)
  await tx.outboxEvent.create({data:{organisationId:c.organisationId,kind:'credential.enrolled_pending',resourceId:key.id}})
  await notifyOwners(tx,c,employeeId,key.id)
  return key
}
export async function reviewCredential(tx:Tx,c:Workspace,id:string,{decision,reason}:CredentialDecision) {
  requireRole(c,'OWNER','SUPERVISOR')
  const scope={organisationId:c.organisationId,id}
  const key=await tx.personalCredential.findFirstOrThrow({where:scope,select:{employeeId:true}})
  // Same lock order as attendance; replacement revokes the previous key atomically.
  const employee=await supervisedEmployee(tx,c,key.employeeId)
  const current=await tx.personalCredential.findFirstOrThrow({where:scope,select:{...statusFields,registrationId:true}})
  const status={approve:'approved',revoke:'revoked',reject:'rejected'}[decision]
  if(current.status===status) return tx.personalCredential.findFirstOrThrow({where:scope,select:statusFields})
  if(current.status!==(decision==='revoke'?'approved':'pending')) throw new ApiError('CREDENTIAL_STATE_CONFLICT')
  if(decision==='approve') {
    if (!current.registrationId) throw new ApiError('SUPERVISED_REGISTRATION_REQUIRED')
    if (employee.status!=='active') throw new ForbiddenException()
    // Serialize approval against a policy change so a backup-eligible key
    // cannot be approved using the previous, less restrictive policy.
    await tx.$queryRaw`SELECT id FROM organisations WHERE id=${c.organisationId}::uuid FOR SHARE`
    const {attendanceSecurity,registrationMode}=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId}})
    const grant=await tx.deviceRegistration.findFirst({where:{id:current.registrationId,organisationId:c.organisationId,employeeId:key.employeeId,cancelledAt:null}})
    if (!grant || (grant.automatic && (registrationMode!=='automatic' || grant.issuedBy!==employee.membershipId))) {
      throw new ApiError('SUPERVISED_REGISTRATION_REQUIRED')
    }
    if (attendanceSecurity==='required_non_backup' && current.backupEligible) throw new ApiError('BACKUP_ELIGIBLE_CREDENTIAL')
    const old=await tx.personalCredential.findFirst({where:{organisationId:c.organisationId,employeeId:key.employeeId,status:'approved'},select:{id:true}})
    if(old && grant.automatic) throw new ApiError('REPLACEMENT_REQUEST_REQUIRED')
    if(old) {
      await tx.personalCredential.update({where:{id:old.id},data:{status:'revoked',revokedAt:new Date(),revocationReason:'replaced'},select:{id:true}})
      await audit(tx,c,'credential.revoked_on_replacement',old.id)
    }
    await tx.employee.update({where:{id:key.employeeId},data:{replacementRequestedAt:null},select:{id:true}})
  }
  await audit(tx,c,`credential.${status}`,id)
  if (employee.membershipId) await tx.outboxEvent.create({data:{organisationId:c.organisationId,
    recipientId:employee.membershipId,kind:'credential.'+status,resourceId:id}})
  return tx.personalCredential.update({where:scope,data:{status,
    ...(decision==='approve' && {approvedAt:new Date(),approvedBy:c.membershipId}),
    ...(decision==='revoke' && {revokedAt:new Date(),revocationReason:reason})},select:statusFields})
}
export async function assertionOptions(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:AssertionRequest) {
  const {credential,location}=input
  if (credential.method==='QR' ? credential.pin!==undefined || credential.workplaceId!==undefined : credential.token!==undefined) throw new BadRequestException()
  const employee=await lockEmployee(tx,c,employeeId)
  if (employee.membershipId!==c.membershipId || employee.status!=='active') throw new ForbiddenException()
  const at=new Date()
  const site=await timed('challenge_workplace_resolution',()=>resolveWorkplace(tx,c.organisationId,employeeId,credential,at))
  if (!site) throw new ApiError('WORKPLACE_VERIFICATION_FAILED')
  const open=input.action==='CHECK_OUT' && await tx.attendanceSession.findFirst({where:{organisationId:c.organisationId,
    employeeId,sessionStatus:'OPEN'},select:{workDate:true}})
  const day=open ? open.workDate : site.day
  const assigned=day.getTime()===site.day.getTime() ? site.assigned : !!(await tx.employeeWorkplace.findFirst({
    where:{organisationId:c.organisationId,employeeId,workplaceId:site.id,...effective(day)},select:{id:true}}))
  if (!assigned) throw new ApiError('WORKPLACE_VERIFICATION_FAILED')
  const rejected=await timed('challenge_credential',()=>credentialRejection(tx,c.organisationId,employeeId,credential,site,at))
  // Return so that the PIN failure counter commits.
  if (rejected) return new ApiError(rejected==='rate_limited'?'RATE_LIMITED':'WORKPLACE_VERIFICATION_FAILED')
  if (!freshCapture(location.capturedAt,at)) throw new ApiError('STALE_LOCATION')
  const keys=await tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId},orderBy:{createdAt:'desc'},
    select:{credentialId:true,status:true,backupEligible:true}})
  const {attendanceSecurity}=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true}})
  const allowed=keys.filter(k=>k.status==='approved' && !(attendanceSecurity==='required_non_backup' && k.backupEligible))
  if (!allowed.length) {
    if(keys.some(k=>k.status==='approved' && k.backupEligible)) throw new ApiError('BACKUP_ELIGIBLE_CREDENTIAL')
    if(keys.some(k=>k.status==='pending')) throw new ApiError('CREDENTIAL_PENDING')
    if(keys[0]?.status==='revoked') throw new ApiError('CREDENTIAL_REVOKED')
    throw new ApiError('ATTENDANCE_VERIFICATION_FAILED')
  }
  return {challenge:await issue(tx,c,employeeId,sessionId,input.action,input.clientRequestId,attendanceBinding(input,site.id)),timeout,rpId:relyingParty().expectedRPID,
    userVerification:'required',allowCredentials:allowed.map(descriptor)}
}

// Caller holds the employee lock and the organisation membership/policy lock.
export async function verifyAttendance(tx:Tx,c:Workspace,employeeId:string,sessionId:string|undefined,
  request:AssertionRequest,assertion:AssertionInput|undefined,policy:string,siteId:string):Promise<{id?:string;error?:string;detail?:string}> {
  if (!assertion && policy==='optional') return {}
  const failed=(detail:string)=>({error:'attendance_verification_failed',detail})
  if (!assertion) {
    const keys=await tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId},orderBy:{createdAt:'desc'},select:{id:true,status:true,backupEligible:true}})
    if (keys.some(k=>k.status==='approved' && !(policy==='required_non_backup' && k.backupEligible))) return failed('assertion_required')
    if (keys.some(k=>k.status==='pending')) return {error:'credential_pending'}
    if (keys[0]?.status==='revoked') return {error:'credential_revoked'}
    return {error:'device_registration_required',detail:keys.some(k=>k.status==='approved')?'credential_policy_mismatch':'no_approved_credential'}
  }
  if (!sessionId) return failed('session_missing')
  const row=await consume(tx,c,employeeId,sessionId,request.action,request.clientRequestId)
  const key=await tx.personalCredential.findFirst({where:{organisationId:c.organisationId,employeeId,credentialId:assertion.id}})
  if (key?.status==='revoked') return {error:'credential_revoked'}
  if (!row) return failed('challenge_missing_or_expired')
  if (row.binding!==attendanceBinding(request,siteId)) return failed('challenge_payload_mismatch')
  if (!key) return failed('credential_not_found')
  if (key.status==='pending') return {error:'credential_pending'}
  if (key.status!=='approved' || (policy==='required_non_backup' && key.backupEligible)) return failed('credential_policy_mismatch')
  if (assertion.userHandle!==undefined && assertion.userHandle!==Buffer.from(employeeId).toString('base64url')) return failed('user_handle_mismatch')
  let verification
  try {
    verification=await verifyAuthenticationResponse({...relyingParty(),expectedChallenge:row.challenge,
      credential:{id:key.credentialId,publicKey:key.publicKey,counter:Number(key.counter)},
      response:{id:key.credentialId,rawId:key.credentialId,type:'public-key',clientExtensionResults:{},
        response:{clientDataJSON:assertion.clientDataJSON,authenticatorData:assertion.authenticatorData,signature:assertion.signature,userHandle:assertion.userHandle}}})
  } catch { return failed('invalid_assertion') }
  const info=verification.authenticationInfo
  if (!verification.verified) return failed('invalid_assertion')
  if ((info.credentialDeviceType==='multiDevice')!==key.backupEligible) return failed('credential_policy_mismatch')
  await tx.personalCredential.update({where:{id:key.id},data:{counter:info.newCounter,backedUp:info.credentialBackedUp,lastVerifiedAt:new Date()},select:{id:true}})
  return {id:key.id}
}
