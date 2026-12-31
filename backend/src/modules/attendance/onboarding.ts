import { ApiError } from '../../common/api-error'
import { audit, Tx, Workspace } from '../../database/tenant'
import { buildMailEnvelope, escapeHtml } from '../auth/mail'

// A supervised grant, a replacement or a pending decision must never be
// superseded by a sign-in from another browser.
export async function automaticAvailable(tx:Tx, c:Workspace, employeeId:string) {
  if (c.role === 'OWNER') return false
  const scope = {organisationId:c.organisationId,employeeId}
  const org = await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{registrationMode:true}})
  if (org.registrationMode !== 'automatic') return false
  const user = await tx.user.findUniqueOrThrow({where:{id:c.userId},select:{email:true,emailVerifiedAt:true}})
  if (!user.emailVerifiedAt) return false
  const invitation = await tx.invitation.findFirst({where:{...scope,email:user.email,acceptedAt:{not:null},revokedAt:null},select:{id:true}})
  if (!invitation) return false
  if (await tx.personalCredential.findFirst({where:{...scope,status:{in:['approved','pending','revoked']}},select:{id:true}})) return false
  return !(await tx.deviceRegistration.findFirst({where:{...scope,automatic:false,cancelledAt:null,expiresAt:{gt:new Date()}},select:{id:true}}))
}

// Called under the employee row lock after a recent authenticated login.
// The server-issued, single-use WebAuthn challenge is the only token needed.
export async function automaticGrant(tx:Tx,c:Workspace,employeeId:string) {
  if (!await automaticAvailable(tx,c,employeeId)) throw new ApiError('SUPERVISED_REGISTRATION_REQUIRED')
  const scope={organisationId:c.organisationId,employeeId}
  const now = new Date()
  await tx.deviceRegistration.updateMany({where:{...scope,cancelledAt:null},data:{cancelledAt:now,codeHash:null}})
  const grant = await tx.deviceRegistration.create({data:{...scope,automatic:true,issuedBy:c.membershipId,
    consumedAt:now,expiresAt:new Date(now.getTime()+90_000)},select:{id:true}})
  await audit(tx,c,'credential.automatic_started',employeeId)
  return grant
}

export async function notifyOwners(tx:Tx,c:Workspace,employeeId:string,keyId:string) {
  const organisationId = c.organisationId
  const employee = await tx.employee.findFirstOrThrow({where:{organisationId,id:employeeId},select:{fullName:true}})
  const org = await tx.organisation.findUniqueOrThrow({where:{id:organisationId},select:{name:true,slug:true}})
  const owners = await tx.membership.findMany({where:{organisationId,role:'OWNER',status:'ACTIVE',
    userId:{not:c.userId},user:{status:'ACTIVE',emailVerifiedAt:{not:null}}},select:{id:true,user:{select:{email:true}}}})
  const url = new URL('/workspace/'+encodeURIComponent(org.slug)+'/settings#device-requests',process.env.APP_ORIGIN).href
  const intro = employee.fullName+' requested approval for an attendance device at '+org.name+'.'
  const instruction = 'Confirm the request with the employee before approving it. If you do not recognise it, reject it.'
  for (const owner of owners) {
    await tx.authMail.create({data:{organisationId,kind:'device_review',idempotencyKey:'device-review:'+keyId+':'+owner.id,
      ciphertext:buildMailEnvelope({to:owner.user.email,subject:'Nthawi device approval request',
        text:[intro,instruction,url].join('\n\n'),
        html:'<p>'+escapeHtml(intro)+'</p><p>'+instruction+'</p><a href="'+escapeHtml(url)+'">Review device request</a>'})}})
  }
}
