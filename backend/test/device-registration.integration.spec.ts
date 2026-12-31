import { randomBytes, randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { createApp } from '../src/http'
import { digest, open } from '../src/common/secrets'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { expectOpenApiResponse } from './openapi-response.helper'
import { assertion, registration } from './webauthn-fixture'

describe('supervised attendance device lifecycle',()=>{
  let app:INestApplication, db:Database, tenants:Tenants
  beforeAll(async()=>{
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated test database')
    app=await createApp()
    await app.init()
    db=app.get(Database)
    tenants=app.get(Tenants)
  })
  afterAll(async()=>{await app?.close()})

  async function fixture() {
    const person=async()=>{
      const email=`${randomUUID()}@example.test`,raw=randomBytes(32).toString('base64url')
      const user=await db.user.create({data:{email,passwordHash:'unused',emailVerifiedAt:new Date(),status:'ACTIVE',fullName:'Device fixture'}})
      const session=await db.session.create({data:{userId:user.id,tokenHash:digest(raw),expiresAt:new Date(Date.now()+3600_000)}})
      return {userId:user.id,email,sessionId:session.id,cookie:`ws_session=${raw}`}
    }
    const [owner,worker,manager]=await Promise.all([person(),person(),person()])
    const org=await tenants.create(owner.userId,'Supervised devices')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.userId,org.id,work)
    const add=async(user:typeof worker,role:string)=>run(async(tx,c)=>{
      const m=await tx.membership.create({data:{userId:user.userId,organisationId:c.organisationId,role}})
      return tx.employee.create({data:{organisationId:org.id,membershipId:m.id,employeeCode:randomUUID(),email:user.email,
        fullName:'Employee',position:'Staff',role:role.toLowerCase(),status:'active',employmentStartDate:new Date('2000-01-01')}})
    })
    const employee=await add(worker,'EMPLOYEE'), supervisor=await add(manager,'SUPERVISOR')
    const root=`/api/v1/organisations/${org.id}/attendance/security`
    const send=(method:'get'|'post'|'put'|'delete',path:string,actor:typeof owner,body?:object)=>
      request(app.getHttpServer())[method](root+path).set({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1',Cookie:actor.cookie}).send(body)
    const path=`/employees/${employee.id}/registration-code`
    const issue=async(actor=owner)=>(await send('post',path,actor,{identityVerified:true}).expect(201)).body.registrationCode as string
    const start=(registrationCode:string,actor=worker)=>send('post','/registration/options',actor,{registrationCode})
    const enrol=async(backup=false)=>{
      const options=await start(await issue()).expect(201)
      const origin=process.env.APP_ORIGIN!
      return send('post','/registration',worker,registration(options.body.challenge,origin,new URL(origin).hostname,backup).input)
    }
    const approve=(id:string,actor=owner)=>send('post',`/credentials/${id}/review`,actor,{decision:'approve'})
    return {org,run,send,owner,manager,supervisor,worker,employee,path,issue,start,enrol,approve}
  }

  it('allows an invited worker to enrol without a shared code but requires independent approval', async()=>{
    const {org,run,send,worker,employee,owner,approve}=await fixture()
    const begin=()=>send('post','/registration/automatic',worker)
    await begin().expect(409)
    await run(tx=>tx.invitation.create({data:{organisationId:org.id,employeeId:employee.id,email:worker.email,
      role:'employee',tokenHash:randomUUID(),expiresAt:new Date(Date.now()+600000),acceptedAt:new Date()}}))
    const mode=(registrationMode:string)=>send('put','/policy',owner,{attendanceSecurity:'required',registrationMode}).expect(200)
    await mode('supervised')
    await begin().expect(409)
    await mode('automatic')
    expect((await send('get','/status',worker)).body.automaticAvailable).toBe(true)
    const origin=process.env.APP_ORIGIN!
    const start=await begin().expect(201)
    const input=registration(start.body.challenge,origin,new URL(origin).hostname).input
    const finish=()=>send('post','/registration',worker,input)
    const pending=await finish().expect(201)
    expect(pending.body.status).toBe('pending')
    await finish().expect(403)
    await begin().expect(409)
    const mail=await db.authMail.findMany({where:{organisationId:org.id,kind:'device_review'}})
    expect(mail).toHaveLength(1)
    const message=JSON.parse(open(mail[0].ciphertext,'auth-mail'))
    expect(message.to).toBe(owner.email)
    expect(message.text).toContain('/settings#device-requests')
    expect(message.text).not.toContain(start.body.challenge)
    await approve(pending.body.id,worker).expect(403)
    await mode('supervised')
    await approve(pending.body.id).expect(409)
    await mode('automatic')
    await approve(pending.body.id).expect(201)
    await begin().expect(409)
    expect((await send('get','/status',worker)).body.canClockInWithDevice).toBe(true)
    expect(await run(tx=>tx.outboxEvent.count({where:{kind:'credential.approved',resourceId:pending.body.id}}))).toBe(1)
  },30000)

  it('keeps the invited employee when setup is deferred, cancelled or the invitation changes identity',async()=>{
    const {org,owner,worker,run,send}=await fixture()
    const root=`/api/v1/organisations/${org.id}/employees`
    const headers={Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1',Cookie:owner.cookie}
    const input={email:`${randomUUID()}@example.test`,fullName:'Invitee',employeeCode:'new',position:'Staff',role:'employee'}
    const saved=await request(app.getHttpServer()).post(root).set(headers).send(input).expect(201)
    const id=saved.body.id, path=`/employees/${id}/registration-code`
    const profile=async(state:string)=>{
      const result=await request(app.getHttpServer()).get(`${root}/${id}`).set(headers).expect(200)
      expect(result.body).toMatchObject({id,status:'invited',attendanceRegistrationState:state,attendanceReady:false})
    }
    await profile('not_registered')
    await send('put','/policy',owner,{attendanceSecurity:'optional'}).expect(200)
    const optional=await request(app.getHttpServer()).get(`/api/v1/organisations/${org.id}/attendance/me/today`).set('Cookie',worker.cookie).expect(200)
    expect(optional.body.employee).toMatchObject({status:'active',attendanceRegistrationState:'not_registered',attendanceReady:true})
    await profile('not_registered')
    await send('post',path,owner,{identityVerified:true}).expect(201)
    await profile('pending_registration')
    await send('delete',path,owner).expect(204)
    await profile('not_registered')
    await send('post',path,owner,{identityVerified:true}).expect(201)
    await request(app.getHttpServer()).put(`${root}/${id}`).set(headers).send({...input,email:owner.email}).expect(200)
    await profile('not_registered')
    await send('post',path,owner,{identityVerified:true}).expect(403)
    expect(await run(tx=>tx.deviceRegistration.count({where:{employeeId:id,cancelledAt:null}}))).toBe(0)
  },30_000)

  it('lets an invited employee redeem their employer-issued code only after activation',async()=>{
    const {org,owner,send}=await fixture()
    const api=request(app.getHttpServer()), origin=process.env.APP_ORIGIN!
    const headers={Origin:origin,'X-Nthawi-Request':'1'}
    const ownerHeaders={...headers,Cookie:owner.cookie}
    const employee={email:`${randomUUID()}@device-invite.test`,fullName:'Invited employee',employeeCode:'ONBOARD',position:'Staff',role:'employee'}
    const password=randomUUID()
    await db.user.create({data:{email:employee.email,fullName:employee.fullName,passwordHash:await hashPassword(password),
      status:'ACTIVE',emailVerifiedAt:new Date()}})
    const root=`/api/v1/organisations/${org.id}`
    const saved=(await api.post(`${root}/employees`).set(ownerHeaders).send(employee).expect(201)).body
    const {registrationCode}=(await send('post',`/employees/${saved.id}/registration-code`,owner,{identityVerified:true}).expect(201)).body
    const link=(await api.post(`${root}/employees/${saved.id}/activation-link`).set(ownerHeaders).expect(201)).body.activationLink
    const token=new URL(link).searchParams.get('token')
    const preview=(await api.post('/api/v1/auth/invitation').set(headers).send({token}).expect(200)).body
    expect(preview).toMatchObject({organisationId:org.id,attendanceSetupPending:true,attendanceSecurity:'required'})
    expectOpenApiResponse('InvitationController_preview',200,preview)
    const login=await api.post('/api/v1/auth/login').set(headers).send({email:employee.email,password}).expect(200)
    const cookie=login.headers['set-cookie'][0].split(';')[0]
    const start=()=>api.post(`${root}/attendance/security/registration/options`)
      .set({...headers,Cookie:cookie}).send({registrationCode})
    await start().expect(403)
    await api.post('/api/v1/auth/accept-invitation').set(headers).send({token,password}).expect(204)
    await start().expect(201)
    expect((await start().expect(403)).body.error.code).toBe('INVALID_REGISTRATION_CODE')
  },30_000)

  it('scopes the grant, enforces expiry, cancellation, recent login and the per-account guess budget',async()=>{
    const {run,org,owner,worker,manager,employee,send,path,issue,start}=await fixture()
    const expired=randomBytes(16).toString('base64url')
    await run((tx,c)=>tx.deviceRegistration.create({data:{organisationId:org.id,employeeId:employee.id,issuedBy:c.membershipId,
      codeHash:digest(expired),expiresAt:new Date(Date.now()-1000)}}))
    expect((await start(expired).expect(403)).body.error.code).toBe('INVALID_REGISTRATION_CODE')
    const replaced=await issue(), code=await issue()
    expect((await start(replaced).expect(403)).body.error.code).toBe('INVALID_REGISTRATION_CODE')
    await start(code,manager).expect(403)
    const other=await tenants.create(owner.userId,'Separate tenant')
    await tenants.run(owner.userId,other.id,async tx=>{
      const member=await tx.membership.create({data:{organisationId:other.id,userId:worker.userId,role:'EMPLOYEE'}})
      await tx.employee.create({data:{organisationId:other.id,membershipId:member.id,employeeCode:'separate',
        fullName:'Employee',email:worker.email,position:'Staff',status:'active'}})
    })
    const cross=await request(app.getHttpServer()).post(`/api/v1/organisations/${other.id}/attendance/security/registration/options`)
      .set({Cookie:worker.cookie,Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}).send({registrationCode:code}).expect(403)
    expect(cross.body.error.code).toBe('INVALID_REGISTRATION_CODE')
    expect(await tenants.run(owner.userId,other.id,tx=>tx.deviceRegistration.count())).toBe(0)
    expect(await db.deviceRegistration.count()).toBe(0)
    const stored=await run(tx=>tx.deviceRegistration.findFirstOrThrow({where:{cancelledAt:null}}))
    expect(stored.codeHash).toBe(digest(code))
    expect(Math.abs(+stored.expiresAt-+stored.createdAt-300_000)).toBeLessThan(2000)
    await db.session.update({where:{id:worker.sessionId},data:{createdAt:new Date(Date.now()-310_000)}})
    expect((await start(code).expect(403)).body.error.code).toBe('RECENT_LOGIN_REQUIRED')
    await db.session.update({where:{id:worker.sessionId},data:{createdAt:new Date()}})
    const options=await start(code).expect(201)
    const origin=process.env.APP_ORIGIN!
    await send('delete',path,owner).expect(204)
    await send('post','/registration',worker,registration(options.body.challenge,origin,new URL(origin).hostname).input).expect(403)
    const live=await issue()
    for (let i=0;i<7;i++) await start(expired).expect(403)
    expect((await start(live).expect(429)).body.error.code).toBe('RATE_LIMITED')
    expect(await run(tx=>tx.auditLog.count({where:{action:'credential.denied.start.RATE_LIMITED',resourceId:employee.id}}))).toBe(1)
  },30_000)

  it('reports readiness across login, an abandoned ceremony, approval, revocation and replacement',async()=>{
    const {run,org,worker,owner,manager,employee,send,issue,start,approve}=await fixture()
    const api=request(app.getHttpServer()), origin=process.env.APP_ORIGIN!
    const headers={Origin:origin,'X-Nthawi-Request':'1'}
    const password=randomUUID()
    await db.user.update({where:{id:worker.userId},data:{passwordHash:await hashPassword(password),emailVerifiedAt:new Date()}})
    const login=async()=>{
      const result=await api.post('/api/v1/auth/login').set(headers).send({email:worker.email,password}).expect(200)
      return {...worker,cookie:result.headers['set-cookie'][0].split(';')[0] as string}
    }
    const root=`/api/v1/organisations/${org.id}/attendance`
    let actor=worker
    const ready=async(state:string,attendanceReady=false,approvedAttendanceDeviceId:string|null=null)=>{
      const result=await api.get(`${root}/me/today`).set('Cookie',actor.cookie).expect(200)
      expect(result.body.employee).toMatchObject({attendanceRegistrationState:state,attendanceReady,approvedAttendanceDeviceId})
    }
    await api.get(`${root}/me/today`).expect(401)
    await ready('not_registered')
    const code=await issue()
    await ready('pending_registration')
    const abandoned=(await start(code).expect(201)).body
    expectOpenApiResponse('AttendanceSecurityController_start',201,abandoned)
    await ready('pending_registration')
    await api.post('/api/v1/auth/logout').set({...headers,Cookie:actor.cookie}).expect(204)
    actor=await login()
    await ready('not_registered')
    const finish=(challenge:string)=>send('post','/registration',actor,registration(challenge,origin,new URL(origin).hostname).input)
    const invalid=await finish(abandoned.challenge).expect(403)
    expect(invalid.body.error).toMatchObject({code:'REGISTRATION_CHALLENGE_INVALID',message:expect.stringContaining('fresh code')})
    expectOpenApiResponse('AttendanceSecurityController_finish',403,invalid.body)
    expect((await start(code,actor).expect(403)).body.error.code).toBe('INVALID_REGISTRATION_CODE')

    const options=(await start(await issue(),actor).expect(201)).body
    const pending=(await finish(options.challenge).expect(201)).body
    expectOpenApiResponse('AttendanceSecurityController_finish',201,pending)
    await ready('pending_approval')
    expect((await send('get','/me',actor).expect(200)).body).toEqual([pending])
    expect((await send('get','/me',manager).expect(200)).body).toEqual([])
    await send('get','/credentials',actor).expect(403)
    await send('post',`/credentials/${pending.id}/review`,actor,{decision:'approve'}).expect(403)
    const foreign=await tenants.create(owner.userId,'Unrelated device tenant')
    await api.get(`/api/v1/organisations/${foreign.id}/attendance/security/me`).set('Cookie',actor.cookie).expect(403)
    await api.post(`/api/v1/organisations/${foreign.id}/attendance/security/credentials/${pending.id}/review`)
      .set({...headers,Cookie:owner.cookie}).send({decision:'approve'}).expect(404)

    await approve(pending.id).expect(201)
    actor=await login()
    await ready('registered_and_approved',true,pending.attendanceDeviceId)
    expect((await run(tx=>tx.personalCredential.findUniqueOrThrow({where:{id:pending.id}}))).employeeId).toBe(employee.id)
    await send('post',`/credentials/${pending.id}/review`,owner,{decision:'revoke',reason:'lost'}).expect(201)
    await ready('revoked')
    await send('post','/replacement-requests',actor).expect(204)
    await ready('replacement_required')
    const replacementOptions=(await start(await issue(),actor).expect(201)).body
    const replacement=(await finish(replacementOptions.challenge).expect(201)).body
    await ready('pending_approval')
    await approve(replacement.id).expect(201)
    await ready('registered_and_approved',true,replacement.attendanceDeviceId)
    expect(replacement.attendanceDeviceId).not.toBe(pending.attendanceDeviceId)
  },60_000)

  it('requires explicit supervisor delegation and prevents self-approval and approval of legacy pending keys',async()=>{
    const {run,org,owner,manager,supervisor,employee,send,path,issue,approve}=await fixture()
    await send('post',path,manager,{identityVerified:true}).expect(403)
    await send('put',`/managers/${supervisor.membershipId}`,owner,{manageAttendanceCredentials:true}).expect(200)
    await send('post',path,manager,{identityVerified:true}).expect(403)
    await run(async(tx,c)=>{
      const site=await app.get(Workplaces).save(tx,c,{name:'Managed',address:'Depot',latitude:2,longitude:3,locationSource:'MANUAL_MAP'})
      await tx.supervisorWorkplace.create({data:{organisationId:org.id,membershipId:supervisor.membershipId!,workplaceId:site.id}})
      await tx.employeeWorkplace.createMany({data:[employee,supervisor].map(e=>({organisationId:org.id,employeeId:e.id,
        workplaceId:site.id,effectiveFrom:new Date('2000-01-01')}))})
    })
    expect(await issue(manager)).toHaveLength(22)
    const legacy=(id:string)=>run(tx=>tx.personalCredential.create({data:{organisationId:org.id,employeeId:id,
      credentialId:randomUUID(),publicKey:Buffer.from([1]),counter:0,backupEligible:false,backedUp:false}}))
    const own=await legacy(supervisor.id)
    await approve(own.id,manager).expect(403)
    const key=await legacy(employee.id)
    expect((await approve(key.id,manager).expect(409)).body.error.code).toBe('SUPERVISED_REGISTRATION_REQUIRED')
    await send('post',`/credentials/${key.id}/review`,manager,{decision:'reject'}).expect(201)
    await send('put',`/managers/${supervisor.membershipId}`,owner,{manageAttendanceCredentials:false}).expect(200)
    await send('get','/credentials',manager).expect(403)
  },30_000)

  it('enforces signed backup eligibility and serialises replacement and approval',async()=>{
    const {run,org,owner,worker,manager,employee,path,send,start,enrol,approve}=await fixture()
    const policy=(mode:string)=>send('put','/policy',owner,{attendanceSecurity:mode}).expect(200)
    const backup=await enrol(true)
    expect(backup.body).toMatchObject({backupEligible:true,status:'pending'})
    await policy('required_non_backup')
    expect((await approve(backup.body.id).expect(409)).body.error.code).toBe('BACKUP_ELIGIBLE_CREDENTIAL')
    expect((await enrol(true)).body.error.code).toBe('BACKUP_ELIGIBLE_CREDENTIAL')
    const first=await enrol()
    await approve(first.body.id).expect(201)
    const replace={identityVerified:true,replaceExisting:true}
    await send('post',path,manager,replace).expect(403)
    await send('post',path,owner,{replaceExisting:true}).expect(400)
    const codes=await Promise.all([1,2].map(async()=>(await send('post',path,owner,replace).expect(201)).body.registrationCode))
    const options=await Promise.all(codes.map(code=>start(code)))
    expect(options.map(o=>o.status).sort()).toEqual([201,403])
    const origin=process.env.APP_ORIGIN!
    const replacement=registration(options.find(o=>o.status===201)!.body.challenge,origin,new URL(origin).hostname)
    const pending=await send('post','/registration',worker,replacement.input).expect(201)
    const today=await request(app.getHttpServer()).get(`/api/v1/organisations/${org.id}/attendance/me/today`).set('Cookie',worker.cookie).expect(200)
    expect(today.body.employee).toMatchObject({attendanceRegistrationState:'pending_approval',attendanceReady:true,
      approvedAttendanceDeviceId:first.body.attendanceDeviceId,replacementRequestedAt:null})
    const keys=()=>run(tx=>tx.personalCredential.findMany({where:{organisationId:org.id,employeeId:employee.id,status:'approved'}}))
    expect((await keys()).map(k=>k.id)).toEqual([first.body.id])
    // Verify the partial unique index even if a caller omits the application checks.
    await expect(run(tx=>tx.personalCredential.update({where:{id:pending.body.id},data:{status:'approved'}}))).rejects.toMatchObject({code:'P2002'})
    await Promise.all([1,2].map(()=>approve(pending.body.id).expect(201)))
    expect((await keys()).map(k=>k.id)).toEqual([pending.body.id])
    const old=await run(tx=>tx.personalCredential.findUniqueOrThrow({where:{id:first.body.id}}))
    expect(old).toMatchObject({status:'revoked',attendanceDeviceId:first.body.attendanceDeviceId,
      revokedAt:expect.any(Date),revocationReason:'replaced',approvedBy:expect.any(String)})
    expect(old.attendanceDeviceId).not.toEqual(pending.body.attendanceDeviceId)
  },30_000)

  it('rejects an already-issued assertion by a synchronisable key when strict enforcement begins',async()=>{
    const {run,org,owner,worker,employee,send,issue,start,approve}=await fixture()
    const site=await run(async(tx,c)=>{
      const workplace=await app.get(Workplaces).save(tx,c,{name:'Test site',address:'Depot',latitude:2,longitude:3,locationSource:'MANUAL_MAP'})
      await tx.employeeWorkplace.create({data:{organisationId:org.id,employeeId:employee.id,workplaceId:workplace.id,effectiveFrom:new Date('2000-01-01')}})
      return workplace
    })
    const origin=process.env.APP_ORIGIN!, rpId=new URL(origin).hostname
    const options=await start(await issue()).expect(201)
    const synced=registration(options.body.challenge,origin,rpId,true)
    const pending=await send('post','/registration',worker,synced.input).expect(201)
    await approve(pending.body.id).expect(201)
    const payload={action:'CHECK_IN',clientRequestId:randomUUID(),credential:{method:'PIN',pin:site.credentials!.pin,workplaceId:site.id},
      location:{latitude:2,longitude:3,accuracyMetres:1,capturedAt:new Date().toISOString()}}
    const challenge=await send('post','/assertion/options',worker,payload).expect(201)
    await send('put','/policy',owner,{attendanceSecurity:'required_non_backup'}).expect(200)
    const today=await request(app.getHttpServer()).get(`/api/v1/organisations/${org.id}/attendance/me/today`).set('Cookie',worker.cookie).expect(200)
    expect(today.body.employee).toMatchObject({attendanceRegistrationState:'replacement_required',attendanceReady:false})
    expect((await send('post','/assertion/options',worker,payload).expect(409)).body.error.code).toBe('BACKUP_ELIGIBLE_CREDENTIAL')
    const attempt=await request(app.getHttpServer()).post(`/api/v1/organisations/${org.id}/attendance/attempts`)
      .set({Origin:origin,'X-Nthawi-Request':'1',Cookie:worker.cookie})
      .send({...payload,assertion:assertion(synced.authenticator,challenge.body.challenge,origin,rpId)}).expect(201)
    expect(attempt.body).toMatchObject({success:false,error:{code:'attendance_verification_failed',detail:'credential_policy_mismatch'}})
    expect(await run(tx=>tx.attendanceEvent.count())).toBe(0)
  },30_000)
})
