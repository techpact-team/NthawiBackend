import { ConflictException, ForbiddenException } from '@nestjs/common'
import { randomBytes } from 'node:crypto'
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server'
import { ApiError } from '../../common/api-error'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import type { AssertionInput, AssertionRequest, CredentialDecision, RegistrationInput } from './personal-credential.dto'

export const statusFields={id:true,employeeId:true,createdAt:true,status:true,backupEligible:true,backedUp:true} as const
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
async function issue(tx:Tx,c:Workspace,employeeId:string,sessionId:string,action:string,clientRequestId:string|null) {
  const scope={organisationId:c.organisationId,employeeId,action}
  const data={sessionId,clientRequestId,challenge:randomBytes(32).toString('base64url'),expiresAt:new Date(Date.now()+timeout)}
  await tx.attendanceChallenge.upsert({where:{organisationId_employeeId_action:scope},create:{...scope,...data},update:data})
  return data.challenge
}
async function consume(tx:Tx,c:Workspace,employeeId:string,sessionId:string,action:string,requestId:string|null) {
  const [row]=await tx.$queryRaw<{challenge:string}[]>`DELETE FROM attendance_challenges
    WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${employeeId}::uuid AND action=${action}
      AND session_id=${sessionId}::uuid AND client_request_id IS NOT DISTINCT FROM ${requestId}::uuid
      AND expires_at>clock_timestamp() RETURNING challenge`
  return row?.challenge
}
export async function registrationOptions(tx:Tx,c:Workspace,e:{id:string;email:string;fullName:string},sessionId:string) {
  await recentLogin(tx,c,sessionId)
  const keys=await tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId:e.id},select:{credentialId:true}})
  return {challenge:await issue(tx,c,e.id,sessionId,'REGISTER',null),timeout,rp:{id:relyingParty().expectedRPID,name:'Nthawi'},
    user:{id:Buffer.from(e.id).toString('base64url'),name:e.email,displayName:e.fullName},
    pubKeyCredParams:[{type:'public-key',alg:-7}],attestation:'none',authenticatorSelection:{userVerification:'required'},excludeCredentials:keys.map(descriptor)}
}
export async function registerCredential(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:RegistrationInput) {
  await recentLogin(tx,c,sessionId)
  const expectedChallenge=await consume(tx,c,employeeId,sessionId,'REGISTER',null)
  if (!expectedChallenge) return null
  let verification
  try {
    verification=await verifyRegistrationResponse({...relyingParty(),expectedChallenge,supportedAlgorithmIDs:[-7],
      response:{id:input.id,rawId:input.id,type:'public-key',clientExtensionResults:{},
        response:{clientDataJSON:input.clientDataJSON,attestationObject:input.attestationObject}}})
  } catch { return null }
  if (!verification.verified) return null
  const {credential,credentialDeviceType,credentialBackedUp}=verification.registrationInfo
  if (credential.id!==input.id) return null
  const key=await tx.personalCredential.create({data:{organisationId:c.organisationId,employeeId,credentialId:credential.id,
    publicKey:credential.publicKey,counter:credential.counter,backupEligible:credentialDeviceType==='multiDevice',backedUp:credentialBackedUp},select:statusFields})
  await audit(tx,c,'credential.enrolled_pending',key.id)
  return key
}
export async function reviewCredential(tx:Tx,c:Workspace,id:string,decision:CredentialDecision['decision']) {
  requireRole(c,'OWNER')
  const scope={organisationId:c.organisationId,id}
  const key=await tx.personalCredential.findFirstOrThrow({where:scope,select:{employeeId:true}})
  // Same lock order as attendance; replacement revokes the previous key atomically.
  const [employee]=await tx.$queryRaw<{membershipId:string|null}[]>`
    SELECT membership_id AS "membershipId" FROM employees WHERE organisation_id=${c.organisationId}::uuid AND id=${key.employeeId}::uuid FOR UPDATE`
  if (!employee || employee.membershipId===c.membershipId) throw new ForbiddenException()
  const current=await tx.personalCredential.findFirstOrThrow({where:scope,select:statusFields})
  const status={approve:'approved',revoke:'revoked',reject:'rejected'}[decision]
  if(current.status===status) return current
  if(current.status!==(decision==='revoke'?'approved':'pending')) throw new ConflictException()
  if(decision==='approve') {
    // Serialize approval against a policy change so a backup-eligible key
    // cannot be approved using the previous, less restrictive policy.
    await tx.$queryRaw`SELECT id FROM organisations WHERE id=${c.organisationId}::uuid FOR SHARE`
    const {attendanceSecurity}=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true}})
    if (attendanceSecurity==='required_non_backup' && current.backupEligible) throw new ConflictException()
    const old=await tx.personalCredential.findFirst({where:{organisationId:c.organisationId,employeeId:key.employeeId,status:'approved'},select:{id:true}})
    if(old) {
      await tx.personalCredential.update({where:{id:old.id},data:{status:'revoked'},select:{id:true}})
      await audit(tx,c,'credential.revoked_on_replacement',old.id)
    }
  }
  await audit(tx,c,`credential.${status}`,id)
  return tx.personalCredential.update({where:scope,data:{status},select:statusFields})
}
export async function assertionOptions(tx:Tx,c:Workspace,employeeId:string,sessionId:string,input:AssertionRequest) {
  const keys=await tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId},orderBy:{createdAt:'desc'},
    select:{credentialId:true,status:true,backupEligible:true}})
  const {attendanceSecurity}=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{attendanceSecurity:true}})
  const allowed=keys.filter(k=>k.status==='approved' && !(attendanceSecurity==='required_non_backup' && k.backupEligible))
  if (!allowed.length) {
    if(keys.some(k=>k.status==='pending')) throw new ApiError('CREDENTIAL_PENDING')
    if(keys[0]?.status==='revoked') throw new ApiError('CREDENTIAL_REVOKED')
    throw new ApiError('ATTENDANCE_VERIFICATION_FAILED')
  }
  return {challenge:await issue(tx,c,employeeId,sessionId,input.action,input.clientRequestId),timeout,rpId:relyingParty().expectedRPID,
    userVerification:'required',allowCredentials:allowed.map(descriptor)}
}

// Caller holds the employee lock and the organisation membership/policy lock.
export async function verifyAttendance(tx:Tx,c:Workspace,employeeId:string,sessionId:string|undefined,
  request:AssertionRequest,assertion:AssertionInput|undefined,policy:string):Promise<{id?:string;error?:string;detail?:string}> {
  if (!assertion && policy==='optional') return {}
  const failed=(detail:string)=>({error:'attendance_verification_failed',detail})
  if (!assertion) return failed('assertion_required')
  if (!sessionId) return failed('session_missing')
  const expectedChallenge=await consume(tx,c,employeeId,sessionId,request.action,request.clientRequestId)
  if (!expectedChallenge) return failed('challenge_missing_or_expired')
  const key=await tx.personalCredential.findFirst({where:{organisationId:c.organisationId,employeeId,credentialId:assertion.id}})
  if (!key) return failed('credential_not_found')
  if (key.status==='pending') return {error:'credential_pending'}
  if (key.status==='revoked') return {error:'credential_revoked'}
  if (key.status!=='approved' || (policy==='required_non_backup' && key.backupEligible)) return failed('credential_policy_mismatch')
  if (assertion.userHandle!==undefined && assertion.userHandle!==Buffer.from(employeeId).toString('base64url')) return failed('user_handle_mismatch')
  let verification
  try {
    verification=await verifyAuthenticationResponse({...relyingParty(),expectedChallenge,
      credential:{id:key.credentialId,publicKey:key.publicKey,counter:Number(key.counter)},
      response:{id:key.credentialId,rawId:key.credentialId,type:'public-key',clientExtensionResults:{},
        response:{clientDataJSON:assertion.clientDataJSON,authenticatorData:assertion.authenticatorData,signature:assertion.signature,userHandle:assertion.userHandle}}})
  } catch { return failed('invalid_assertion') }
  const info=verification.authenticationInfo
  if (!verification.verified) return failed('invalid_assertion')
  if ((info.credentialDeviceType==='multiDevice')!==key.backupEligible) return failed('credential_policy_mismatch')
  await tx.personalCredential.update({where:{id:key.id},data:{counter:info.newCounter,backedUp:info.credentialBackedUp},select:{id:true}})
  return {id:key.id}
}
