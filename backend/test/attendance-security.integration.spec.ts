import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { INestApplication } from '@nestjs/common'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Invitations } from '../src/modules/workforce/invitations.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { generateShifts } from '../src/modules/schedules/shifts'
import { assertion, registration } from './webauthn-fixture'
import { expectOpenApiResponse } from './openapi-response.helper'

describe('attendance personal credential policy', () => {
  let app: INestApplication
  const headers=()=>({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'})
  beforeAll(async()=>{
    if(!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
    if(!process.env.ADMIN_ORIGIN) throw Error('Set ADMIN_ORIGIN')
    app=await createApp()
    await app.init()
  })
  afterAll(async()=>{await app?.close()})

  it('requires an approved WebAuthn credential, consumes challenges once and recovers with employer review', async()=>{
    const db=app.get(Database),tenants=app.get(Tenants),staff=app.get(Employees),sites=app.get(Workplaces)
    const password=randomUUID(),hash=await hashPassword(password)
    const create=()=>db.user.create({data:{email:`${randomUUID()}@test.invalid`,fullName:'Credential test',status:'ACTIVE',passwordHash:hash,emailVerifiedAt:new Date()}})
    const owner=await create(),worker=await create(),intruder=await create()
    const org=await tenants.create(owner.id,'Credential policy test')
    const other=await tenants.create(intruder.id,'Unrelated organisation')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.id,org.id,work)
    const site=await run((tx,c)=>sites.save(tx,c,{name:'Secure site',address:'Test',latitude:-13.95,longitude:33.78,locationSource:'MANUAL_MAP'}))
    const schedule=await run((tx,c)=>app.get(Schedules).save(tx,c,{name:'Secure hours',days:[0,1,2,3,4,5,6],
      startTime:'08:00',endTime:'17:00',graceMinutes:10,breakMinutes:30}))
    const employee=await run((tx,c)=>staff.save(tx,c,{email:worker.email,fullName:worker.fullName,employeeCode:randomUUID(),
      position:'Guard',role:'employee',workplaceId:site.id,scheduleId:schedule.id}))
    const invitation=await run((tx,c)=>staff.invite(tx,c,employee.id,true))
    await app.get(Invitations).redeem(new URL(invitation!.activationLink).searchParams.get('token')!,password)

    const login=async(email:string)=>{
      const response=await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers()).send({email,password}).expect(200)
      expect(response.body.platformAdmin).toBe(false)
      return response.headers['set-cookie'][0].split(';')[0]
    }
    const ownerCookie=await login(owner.email),workerCookie=await login(worker.email),intruderCookie=await login(intruder.email)
    const root=`/api/v1/organisations/${org.id}`
    const get=(path:string,cookie:string)=>request(app.getHttpServer()).get(`${root}${path}`).set('Cookie',cookie)
    const post=(path:string,cookie:string,body:object)=>request(app.getHttpServer()).post(`${root}${path}`).set(headers()).set('Cookie',cookie).send(body)
    const put=(path:string,cookie:string,body:object)=>request(app.getHttpServer()).put(`${root}${path}`).set(headers()).set('Cookie',cookie).send(body)

    const policy=await put('/attendance/security/policy',ownerCookie,{attendanceSecurity:'required'}).expect(200)
    expect(policy.body).toEqual({attendanceSecurity:'required'})
    expectOpenApiResponse('AttendanceSecurityController_policy',200,policy.body)
    await put('/attendance/security/policy',workerCookie,{attendanceSecurity:'optional'}).expect(403)
    await get('/attendance/security/credentials',intruderCookie).expect(403)
    await get('/attendance/security/credentials',workerCookie).expect(403)
    await request(app.getHttpServer()).get(`/api/v1/organisations/${other.id}/attendance/security/me`)
      .set('Cookie',workerCookie).expect(403)
    const mine=await get('/attendance/security/me',workerCookie).expect(200)
    expect(mine.body).toEqual([])

    await run(async(tx,c)=>{
      await generateShifts(tx,c.organisationId,employee.id)
      const shift=await tx.plannedShift.findFirstOrThrow({where:{organisationId:c.organisationId,employeeId:employee.id}})
      await tx.plannedShift.update({where:{id:shift.id},data:{scheduledStartAt:new Date(Date.now()-3600_000),scheduledEndAt:new Date(Date.now()+7200_000)}})
    })
    const siteDay=await run(async(tx,c)=>(await tx.$queryRaw<{day:Date}[]>`SELECT (now() AT TIME ZONE timezone)::date AS day FROM organisations WHERE id=${c.organisationId}::uuid`)[0].day)
    const location={latitude:site.latitude,longitude:site.longitude,accuracyMetres:5,capturedAt:new Date().toISOString()}
    const attempt=(credential:{method:'QR';token:string},clientRequestId:string,assertionInput?:unknown)=>
      post('/attendance/attempts',workerCookie,{action:'CHECK_IN',clientRequestId,credential,location,...(assertionInput?{assertion:assertionInput}:{})}).expect(201)
    const qr={method:'QR' as const,token:site.credentials!.qrToken}

    // Shared login credentials alone cannot authorise attendance once the policy is on.
    const unenrolled=await attempt(qr,randomUUID())
    expect(unenrolled.body).toMatchObject({success:false,error:{code:'attendance_verification_failed'}})
    const sharedLogin=await login(worker.email)
    const shared=await request(app.getHttpServer()).post(`${root}/attendance/attempts`)
      .set(headers()).set('Cookie',sharedLogin).send({action:'CHECK_IN',clientRequestId:randomUUID(),credential:qr,location}).expect(201)
    expect(shared.body.success).toBe(false)

    // Registration needs a recent login and a server-issued challenge.
    const options=await post('/attendance/security/registration/options',workerCookie,{}).expect(201)
    expectOpenApiResponse('AttendanceSecurityController_start',201,options.body)
    const origin=process.env.APP_ORIGIN!,rpId=new URL(origin).hostname
    const enrolled=registration(options.body.challenge,origin,rpId)
    const pending=await post('/attendance/security/registration',workerCookie,enrolled.input).expect(201)
    expect(pending.body).toMatchObject({status:'pending',backupEligible:false})
    expectOpenApiResponse('AttendanceSecurityController_finish',201,pending.body)
    await post('/attendance/security/registration',workerCookie,enrolled.input).expect(403)
    const pendingAttempt=await attempt(qr,randomUUID(),assertion(enrolled.authenticator,options.body.challenge,origin,rpId))
    expect(pendingAttempt.body).toMatchObject({success:false,error:{code:'attendance_verification_failed'}})
    const pendingDirect=await get('/attendance/security/me',workerCookie).expect(200)
    expect(pendingDirect.body[0]).toMatchObject({status:'pending'})

    await post(`/attendance/security/credentials/${pending.body.id}/review`,ownerCookie,{decision:'approve'}).expect(201)
    const approved=await get('/attendance/security/me',workerCookie).expect(200)
    expect(approved.body[0].status).toBe('approved')

    const requestId=randomUUID()
    const challenge=await post('/attendance/security/assertion/options',workerCookie,{action:'CHECK_IN',clientRequestId:requestId}).expect(201)
    expect(challenge.body).toMatchObject({rpId,userVerification:'required'})
    expectOpenApiResponse('AttendanceSecurityController_assertion',201,challenge.body)
    const proof=assertion(enrolled.authenticator,challenge.body.challenge,origin,rpId,undefined,Buffer.from(employee.id).toString('base64url'))
    const body={action:'CHECK_IN',clientRequestId:requestId,credential:qr,location,assertion:proof}
    const accepted=await post('/attendance/attempts',workerCookie,body).expect(201)
    expect(accepted.body).toMatchObject({success:true,data:{action:'CHECK_IN'}})
    expectOpenApiResponse('AttendanceController_submit',201,accepted.body)

    // An interrupted retry with the original ID and identical payload recovers the receipt,
    // even though the server-side challenge was consumed by the first request.
    const retry=await post('/attendance/attempts',workerCookie,body).expect(201)
    expect(retry.body).toEqual(accepted.body)
    const actionMismatch=await post('/attendance/attempts',workerCookie,{...body,action:'CHECK_OUT'}).expect(409)
    expect(actionMismatch.body.error.code).toBe('CONFLICT')
    const conflicting=await post('/attendance/attempts',workerCookie,{...body,location:{...location,accuracyMetres:6}}).expect(409)
    expect(conflicting.body.error.code).toBe('CONFLICT')
    const replay=await post('/attendance/attempts',workerCookie,{...body,clientRequestId:randomUUID()})
    expect(replay.body).toMatchObject({success:false,error:{code:'attendance_verification_failed'}})

    // A fresh challenge is required for check-out; the check-in challenge cannot be reused.
    const checkOutId=randomUUID()
    const outChallenge=await post('/attendance/security/assertion/options',workerCookie,{action:'CHECK_OUT',clientRequestId:checkOutId}).expect(201)
    const outProof=assertion(enrolled.authenticator,outChallenge.body.challenge,origin,rpId)
    const checkedOut=await post('/attendance/attempts',workerCookie,{action:'CHECK_OUT',clientRequestId:checkOutId,
      credential:qr,location,assertion:outProof}).expect(201)
    expect(checkedOut.body).toMatchObject({success:true,data:{record:{sessionStatus:'COMPLETED'}}})

    // Expired challenges are rejected.
    const staleId=randomUUID()
    const staleChallenge=await post('/attendance/security/assertion/options',workerCookie,{action:'CHECK_IN',clientRequestId:staleId}).expect(201)
    await run(tx=>tx.attendanceChallenge.update({where:{organisationId_employeeId_action:{
      organisationId:org.id,employeeId:employee.id,action:'CHECK_IN'}},data:{expiresAt:new Date(Date.now()-1000)}}))
    const staleProof=assertion(enrolled.authenticator,staleChallenge.body.challenge,origin,rpId)
    const stale=await post('/attendance/attempts',workerCookie,{action:'CHECK_IN',clientRequestId:staleId,credential:qr,location,assertion:staleProof}).expect(201)
    expect(stale.body.success).toBe(false)

    // Revoked credentials cannot authorise attendance, and recovery still needs owner review.
    await post(`/attendance/security/credentials/${pending.body.id}/review`,ownerCookie,{decision:'revoke'}).expect(201)
    const afterRevoke=await post('/attendance/security/assertion/options',workerCookie,{action:'CHECK_IN',clientRequestId:randomUUID()}).expect(403)
    expect(afterRevoke.body.error.code).toBe('CREDENTIAL_REVOKED')

    const fresh=await login(worker.email)
    const replacementOptions=await post('/attendance/security/registration/options',fresh,{}).expect(201)
    const replacement=registration(replacementOptions.body.challenge,origin,rpId)
    const replacementKey=await post('/attendance/security/registration',fresh,replacement.input).expect(201)
    expect(replacementKey.body.status).toBe('pending')
    await post(`/attendance/security/credentials/${replacementKey.body.id}/review`,ownerCookie,{decision:'approve'}).expect(201)
    const keys=await get('/attendance/security/me',fresh).expect(200)
    expect(keys.body).toEqual(expect.arrayContaining([
      expect.objectContaining({id:pending.body.id,status:'revoked'}),
      expect.objectContaining({id:replacementKey.body.id,status:'approved'}),
    ]))
    const indicators=await get('/attendance/security/indicators',ownerCookie).expect(200)
    expectOpenApiResponse('AttendanceSecurityController_indicators',200,indicators.body)

    // The worker's own history must match the owner's report for the same local date.
    const date=siteDay.toISOString().slice(0,10)
    const personal=await get(`/attendance/me/history?from=${date}&to=${date}`,fresh).expect(200)
    const employer=await get(`/attendance?from=${date}&to=${date}`,ownerCookie).expect(200)
    expect(personal.body).toEqual(employer.body)
    const personalSummary=await get(`/dashboard/summary?from=${date}&to=${date}`,fresh).expect(200)
    expect(personalSummary.body.expected).toBe(personal.body.length)
    const employerSummary=await get(`/dashboard/summary?from=${date}&to=${date}`,ownerCookie).expect(200)
    expect(employerSummary.body).toEqual(personalSummary.body)
    const csv=await get(`/reports/export?from=${date}&to=${date}`,ownerCookie).expect(200)
    expect(csv.text).toContain('"Work date","Employee ID","Workplace ID"')
    expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:employee.id,eventType:{in:['CHECK_IN','CHECK_OUT']}}}))).toBe(2)
  },120_000)
})
