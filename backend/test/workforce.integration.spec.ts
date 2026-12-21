import { randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tx, Workspace, Tenants } from '../src/database/tenant'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Invitations } from '../src/modules/workforce/invitations.service'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { generateShifts } from '../src/modules/schedules/shifts'
import { Attendance } from '../src/modules/attendance/attendance.service'
import { AttemptInput } from '../src/modules/attendance/attempt.dto'
import { Corrections } from '../src/modules/corrections/corrections.module'
import request from 'supertest'
import { expectOpenApiResponse } from './openapi-response.helper'

describe('workforce', () => {
  let app: INestApplication
  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use a test database')
    app=await createApp()
    await app.init()
  })
  afterAll(async()=>{await app?.close()})
  const employeeLimitSetting=process.env.EMPLOYEE_LIMIT_ENFORCED
  afterEach(()=>{
    if(employeeLimitSetting===undefined) delete process.env.EMPLOYEE_LIMIT_ENFORCED
    else process.env.EMPLOYEE_LIMIT_ENFORCED=employeeLimitSetting
  })
  it('requires an eligible employee, assignment, credential and shift even at the workplace centre', async () => {
    const tenants=app.get(Tenants), sites=app.get(Workplaces), attendance=app.get(Attendance)
    const user=await app.get(Database).user.create({data:{fullName:'Clock fixture',email:`${randomUUID()}@test.invalid`,
      status:'ACTIVE',passwordHash:'disabled-test-login'}})
    const org=await tenants.create(user.id,'Guard checks')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(user.id,org.id,work)
    // Exercise the existing optional-policy enrolment window independently of WebAuthn.
    await run(tx=>tx.organisation.update({where:{id:org.id},data:{attendanceSecurity:'optional'}}))
    const site=await run((tx,c)=>sites.save(tx,c,{name:'Depot',address:'Test',latitude:2,longitude:3,locationSource:'MANUAL_MAP'}))
    const qr={method:'QR' as const,token:site.credentials!.qrToken}
    const submit=(credential:AttemptInput['credential'])=>run((tx,c)=>attendance.submit(tx,c,{
      clientRequestId:randomUUID(),action:'CHECK_IN',credential,
      location:{latitude:site.latitude,longitude:site.longitude,accuracyMetres:1,capturedAt:new Date().toISOString()},
    }))
    await expect(submit(qr)).rejects.toMatchObject({status:403})
    const employee=await run((tx,c)=>tx.employee.create({data:{
      organisationId:org.id,membershipId:c.membershipId,employeeCode:'E1',fullName:user.fullName,email:user.email,
      position:'Guard',status:'active',employmentStartDate:new Date('2000-01-01'),employmentEndDate:new Date('2001-01-01'),
    }}))
    expect(await submit(qr)).toMatchObject({success:false,error:{code:'workplace_not_assigned'}})
    await run(tx=>tx.employeeWorkplace.create({data:{organisationId:org.id,employeeId:employee.id,
      workplaceId:site.id,effectiveFrom:employee.employmentStartDate}}))
    expect(await submit(qr)).toMatchObject({success:false,error:{code:'employment_inactive'}})
    await run(tx=>tx.employee.update({where:{id:employee.id},data:{employmentEndDate:null}}))
    expect(await submit(qr)).toMatchObject({success:false,error:{code:'missing_schedule_assignment'}})
    const pin=site.credentials!.pin === '00000' ? '00001' : '00000'
    expect(await submit({method:'PIN',workplaceId:site.id,pin})).toMatchObject({success:false,error:{code:'invalid_pin'}})
    await run((tx,c)=>sites.rotate(tx,c,site.id,'qr'))
    expect(await submit(qr)).toMatchObject({success:false,error:{code:'invalid_qr'}})
    expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:employee.id}}))).toBe(0)
    expect(await run(tx=>tx.attendanceSession.count({where:{employeeId:employee.id}}))).toBe(0)
  },30000)

  it('protects credentials, invitation redemption, concurrent quota and unrelated memberships', async () => {
    process.env.EMPLOYEE_LIMIT_ENFORCED='true' // Commercial enforcement; the pilot default suspends the limit.
    const db=app.get(Database), tenants=app.get(Tenants), sites=app.get(Workplaces), staff=app.get(Employees)
    const password=randomUUID()
    const createUser=()=>db.user.create({data:{email:`${randomUUID()}@test.invalid`,fullName:'Test member',status:'ACTIVE',passwordHash:hash}})
    const hash=await hashPassword(password)
    const owner=await createUser(), person=await createUser()
    const a=await tenants.create(owner.id,'A'), b=await tenants.create(person.id,'B')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.id,a.id,work)
    await run(tx=>tx.organisation.update({where:{id:a.id},data:{attendanceSecurity:'optional'}}))
    const originalSite={name:'Front',address:'Test',latitude:-13.95,longitude:179.99985,locationSource:'MANUAL_MAP' as const}
    const w=await run((tx,c)=>sites.save(tx,c,originalSite))
    expect(w.credentials).toMatchObject({pin:expect.stringMatching(/^\d{5}$/)})
    const [stored]=await run((tx,c)=>sites.list(tx,c))
    expect(stored.credentials?.pin).toBeUndefined()
    const employee=(email:string)=>({email,fullName:'Test staff',employeeCode:randomUUID(),position:'Test',role:'employee',workplaceId:w.id})
    const hours={name:'Night',days:[0,1,2,3,4,5,6],startTime:'21:00',endTime:'05:00',graceMinutes:10,breakMinutes:30}
    const schedule=await run((tx,c)=>app.get(Schedules).save(tx,c,hours))
    const e=await run((tx,c)=>staff.save(tx,c,{...employee(person.email),scheduleId:schedule.id}))
    const shared=await run((tx,c)=>staff.invite(tx,c,e.id,true))
    const raw=new URL(shared!.activationLink).searchParams.get('token')!
    await app.get(Invitations).redeem(raw,password)
    await expect(app.get(Invitations).redeem(raw,password)).rejects.toThrow()
    await run(tx=>tx.employee.update({where:{id:e.id},data:{employmentEndDate:new Date('2099-12-31T00:00:00.000Z')}}))
    const login=await request(app.getHttpServer()).post('/api/v1/auth/login')
      .set({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}).send({email:person.email,password}).expect(200)
    const cookie=login.headers['set-cookie'][0].split(';')[0]
    const context=await request(app.getHttpServer()).get(`/api/v1/organisations/${a.id}/attendance/me/today`)
      .set('Cookie',cookie).expect(200)
    expect(context.body.employee.employmentStartDate).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(context.body.employee.employmentEndDate).toBe('2099-12-31')
    expectOpenApiResponse('AttendanceController_context',200,context.body)
    const rejected=await request(app.getHttpServer()).post(`/api/v1/organisations/${a.id}/attendance/attempts`)
      .set({Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1',Cookie:cookie})
      .send({clientRequestId:randomUUID(),action:'CHECK_IN',credential:{method:'QR',token:'A'.repeat(43)},
        location:{latitude:w.latitude,longitude:w.longitude,accuracyMetres:5,capturedAt:new Date().toISOString()}})
      .expect(201)
    expect(rejected.body.success).toBe(false)
    expectOpenApiResponse('AttendanceController_submit',201,rejected.body)
    const receipt=await request(app.getHttpServer()).get(`/api/v1/organisations/${a.id}/attendance/attempts/${rejected.body.attemptId}`)
      .set('Cookie',cookie).expect(200)
    expectOpenApiResponse('AttendanceController_byId',200,receipt.body)
    const selfSites=await tenants.run(person.id,a.id,(tx,c)=>sites.list(tx,c))
    expect(selfSites[0].credentials).toBeNull()
    const snapshot=()=>run(async(tx,c)=>{
      await generateShifts(tx,c.organisationId,e.id)
      return tx.plannedShift.findMany({where:{organisationId:c.organisationId,employeeId:e.id},orderBy:{workDate:'asc'}})
    })
    const shifts=await snapshot()
    expect(shifts.length).toBeGreaterThan(0)
    expect(shifts[0].scheduledStartAt.getUTCHours()).toBe(19)
    expect(shifts[0].scheduledEndAt.getTime()-shifts[0].scheduledStartAt.getTime()).toBe(8*3600_000)
    // Make the first shift a started snapshot even when CI runs before
    // today's night shift starts. The next day's shift remains unstarted.
    if (shifts[0].scheduledStartAt.getTime() > Date.now()) {
      const now=Date.now()
      shifts[0]=await run(tx=>tx.plannedShift.update({where:{id:shifts[0].id},data:{
        scheduledStartAt:new Date(now-3600_000),scheduledEndAt:new Date(now+7*3600_000),
      }}))
    }
    await run((tx,c)=>app.get(Schedules).save(tx,c,{...hours,endTime:'04:00'},schedule.id))
    const afterEdit=await snapshot()
    // Historical / started snapshots stay intact; future unstarted rows retain
    // their identity and reflect the edited schedule.
    expect(afterEdit[0]).toEqual(shifts[0])
    const futureBefore=shifts.find(s=>s.scheduledStartAt.getTime()>Date.now())!
    expect(futureBefore).toBeDefined()
    const futureEdited=afterEdit.find(s=>s.id===futureBefore.id)!
    expect(futureEdited).toBeDefined()
    expect(futureEdited.scheduledEndAt.getTime()-futureEdited.scheduledStartAt.getTime()).toBe(7*3600_000)
    expect(futureEdited.scheduleVersion).toBe(2)
    // Time-relative isolated fixture: the service still reads its clock from PostgreSQL.
    await run(tx=>tx.plannedShift.update({where:{id:shifts[0].id},data:{
      scheduledStartAt:new Date(Date.now()-3600_000),scheduledEndAt:new Date(Date.now()+3600_000),
    }}))
    const url=new URL(process.env.DATABASE_URL!)
    url.searchParams.set('connection_limit','4')
    const pool=new Database({datasourceUrl:url.href})
    const concurrent=new Tenants(pool), clock=app.get(Attendance)
    const submit=(input:AttemptInput)=>concurrent.run(person.id,a.id,(tx,c)=>clock.submit(tx,c,input))
    // A real, non-zero distance across the antimeridian, just inside the 50 m boundary.
    const input:AttemptInput={action:'CHECK_IN',clientRequestId:randomUUID(),credential:{method:'QR',token:w.credentials!.qrToken},
      // A 90-second-old fix represents acquisition, QR decoding and network delay.
      location:{latitude:w.latitude,longitude:-179.99985,accuracyMetres:5,capturedAt:new Date(Date.now()-90_000).toISOString()}}
    try {
      const attemptsPath=`/api/v1/organisations/${a.id}/attendance/attempts`
      const employeeHeaders={Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1',Cookie:cookie}
      for (const invalid of [undefined, [], [input.location], {...input.location,accuracyMetres:undefined},
        {...input.location,accuracyMetres:null}, {...input.location,accuracyMetres:-1}, {...input.location,accuracyMetres:'5'},
        {...input.location,accuracyMetres:10001}, {...input.location,latitude:-91}, {...input.location,longitude:181},
        {...input.location,latitude:undefined}, {...input.location,longitude:null}, {...input.location,capturedAt:undefined},
        {...input.location,capturedAt:'2026-04-31T08:00:00+02:00'}, {...input.location,capturedAt:'2026-W44-3T12:00:00Z'}]) {
        const response=await request(app.getHttpServer()).post(attemptsPath).set(employeeHeaders).send({...input,location:invalid}).expect(400)
        expect(response.body).toMatchObject({success:false,error:{code:'INVALID_INPUT'}})
      }
      expect(await run(tx=>tx.attendanceAttempt.count({where:{clientRequestId:input.clientRequestId}}))).toBe(0)
      // Pre-migration rows have no confirmation metadata. A legacy placeholder must fail closed.
      await run(tx=>tx.workplace.update({where:{id:w.id},data:{
        latitude:0,longitude:0,locationSource:null,locationConfirmedBy:null,locationConfirmedAt:null,
      }}))
      expect(await submit({...input,clientRequestId:randomUUID(),location:{...input.location,latitude:0,longitude:0}}))
        .toMatchObject({success:false,verificationStatus:'REVIEW_REQUIRED',error:{code:'invalid_workplace_configuration',canRetry:false}})
      // A real legacy point remains usable without inventing a confirming administrator.
      await run(tx=>tx.workplace.update({where:{id:w.id},data:{latitude:w.latitude,longitude:w.longitude}}))
      expect(await submit({...input,clientRequestId:randomUUID(),location:{...input.location,longitude:0}})).toMatchObject({success:false,error:{code:'outside_boundary'}})
      for (const offset of [-121000,60000]) {
        expect(await submit({...input,clientRequestId:randomUUID(),location:{...input.location,capturedAt:new Date(Date.now()+offset).toISOString()}}))
          .toMatchObject({success:false,verificationStatus:'REVIEW_REQUIRED',error:{code:'stale_location'}})
      }
      for (const [location,detail] of [
        [{...input.location,accuracyMetres:51},'uncertainty_over_limit'],
        [{...input.location,longitude:w.longitude,latitude:w.latitude+0.00045},'boundary_overlap'],
      ] as const) {
        const response=await request(app.getHttpServer()).post(attemptsPath).set(employeeHeaders)
          .send({...input,clientRequestId:randomUUID(),location}).expect(201)
        expect(response.body).toMatchObject({success:false,verificationStatus:'REVIEW_REQUIRED',error:{code:'low_accuracy',detail}})
        expectOpenApiResponse('AttendanceController_submit',201,response.body)
      }
      expect(await run(tx=>tx.attendanceSession.count({where:{employeeId:e.id}}))).toBe(0)
      const results=await Promise.all([submit(input),submit(input)])
      expect(results[0]).toEqual(results[1])
      expect(results[0]).toMatchObject({success:true,data:{attendanceStatus:'LATE'}})
      const accepted=await run(tx=>tx.attendanceAttempt.findFirstOrThrow({where:{employeeId:e.id,clientRequestId:input.clientRequestId}}))
      expect(accepted.distanceMetres).toBeGreaterThan(32)
      expect(accepted.distanceMetres).toBeLessThan(33)
      const event=await run(tx=>tx.attendanceEvent.findFirstOrThrow({where:{attendanceAttemptId:accepted.id}}))
      expect(event.occurredAt).toEqual(accepted.serverReceivedAt)
      expect(event.occurredAt).not.toEqual(accepted.deviceCapturedAt)
      expect(await submit({...input,clientRequestId:randomUUID()})).toMatchObject({success:false,error:{code:'duplicate_check_in'}})
      await expect(submit({...input,location:{...input.location,accuracyMetres:8}})).rejects.toThrow()
      const pin=w.credentials!.pin!
      const checkouts=await Promise.all([randomUUID(), randomUUID()].map(clientRequestId=>submit({
        ...input,action:'CHECK_OUT',clientRequestId,credential:{method:'PIN',pin,workplaceId:w.id},
      })))
      expect(checkouts).toEqual(expect.arrayContaining([
        expect.objectContaining({success:true,data:expect.objectContaining({record:expect.objectContaining({sessionStatus:'COMPLETED'})})}),
        expect.objectContaining({success:false,error:expect.objectContaining({code:'no_open_check_in'})}),
      ]))
      expect(await run(tx=>tx.attendanceSession.count({where:{employeeId:e.id}}))).toBe(1)
      expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:e.id}}))).toBe(2)
      // Phase 17: capture the original attendance record before any correction.
      const original=await run(tx=>tx.attendanceSession.findFirstOrThrow({where:{employeeId:e.id}}))
      const historic=()=>run(async tx=>({
        attempts:await tx.attendanceAttempt.findMany({where:{employeeId:e.id},orderBy:{id:'asc'}}),
        events:await tx.attendanceEvent.findMany({where:{employeeId:e.id},orderBy:{id:'asc'}}),
        session:await tx.attendanceSession.findUniqueOrThrow({where:{id:original.id}}),
      }))
      const beforeMove=await historic()
      await run((tx,c)=>sites.save(tx,c,{...originalSite,longitude:34,radiusMeters:20},w.id))
      expect(await submit(input)).toEqual(results[0])
      expect(await historic()).toEqual(beforeMove)
      // A known, assigned PIN workplace with no active credential is a site configuration issue.
      await run(tx=>tx.workplaceCredential.updateMany({where:{workplaceId:w.id,status:'ACTIVE'},data:{status:'REVOKED',revokedAt:new Date()}}))
      const misconfigured=await request(app.getHttpServer()).post(attemptsPath).set(employeeHeaders).send({
        ...input,clientRequestId:randomUUID(),credential:{method:'PIN',pin,workplaceId:w.id},
      }).expect(201)
      expect(misconfigured.body).toMatchObject({success:false,verificationStatus:'REVIEW_REQUIRED',
        error:{code:'invalid_workplace_configuration',canRetry:false}})
      expectOpenApiResponse('AttendanceController_submit',201,misconfigured.body)
      const corrections=app.get(Corrections)
      const correction=await concurrent.run(person.id,a.id,(tx,c)=>corrections.submit(tx,c,{
        type:'incorrect_record',date:shifts[0].workDate.toISOString().slice(0,10),reason:'Review the original arrival time',
        proposedCheckIn:new Date(Date.now()-1800_000).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:shifts[0].timezone}),
      }))
      await expect(concurrent.run(person.id,a.id,(tx,c)=>corrections.review(tx,c,correction.id,{decision:'approved'}))).rejects.toThrow()
      for(let i=0;i<2;i++) await run((tx,c)=>corrections.review(tx,c,correction.id,{decision:'approved'}))
      expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:e.id}}))).toBe(3)
      expect(await run(tx=>tx.attendanceSession.findFirstOrThrow({where:{employeeId:e.id}}))).toMatchObject({recordVersion:3,checkInMethod:'CORRECTION',checkOutMethod:'PIN'})
      // Phase 17: confirm snapshots and the immutable adjustment event.
      const approved=await run(tx=>tx.attendanceSession.findFirstOrThrow({where:{id:original.id}}))
      expect(correction.originalCheckInAt).toEqual(original.checkInAt)
      expect(correction.originalCheckOutAt).toEqual(original.checkOutAt)
      expect(approved.checkInAt).toEqual(correction.proposedCheckInAt)
      expect(approved.checkOutAt).toEqual(original.checkOutAt)
      const adjustment=await run(tx=>tx.attendanceEvent.findFirstOrThrow({where:{correctionId:correction.id}}))
      expect(adjustment).toMatchObject({
        eventType:'ADJUSTMENT',
        verificationMethod:'CORRECTION',
        actorUserId:owner.id,
        adjustmentData:{
          before:{in:original.checkInAt.toISOString(),out:original.checkOutAt?.toISOString() ?? null},
          after:{in:approved.checkInAt.toISOString(),out:approved.checkOutAt?.toISOString() ?? null}
        }
      })
      const approvedReview=await run((tx,c)=>corrections.review(tx,c,correction.id,{decision:'approved'}))
      expect(approvedReview).toMatchObject({status:'approved',reviewedBy:owner.id})
      expect(approvedReview.history).toHaveLength(2)
      await expect(run((tx,c)=>corrections.review(tx,c,correction.id,{decision:'rejected'}))).rejects.toMatchObject({status:409})

      const rejection=await concurrent.run(person.id,a.id,(tx,c)=>corrections.submit(tx,c,{
        type:'incorrect_record',date:shifts[0].workDate.toISOString().slice(0,10),
        reason:'Reject this proposed departure change',
        proposedCheckOut:new Date(Date.now()-600_000).toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:shifts[0].timezone})
      }))
      expect(rejection.originalCheckInAt).toEqual(approved.checkInAt)
      expect(rejection.originalCheckOutAt).toEqual(approved.checkOutAt)
      const rejected=await run((tx,c)=>corrections.review(tx,c,rejection.id,{decision:'rejected',note:'Test rejection'}))
      expect(rejected).toMatchObject({status:'rejected',reviewedBy:owner.id,reviewComment:'Test rejection'})
      expect(rejected.history).toHaveLength(2)
      expect(await run((tx,c)=>corrections.review(tx,c,rejection.id,{decision:'rejected'}))).toEqual(rejected)
      await expect(run((tx,c)=>corrections.review(tx,c,rejection.id,{decision:'approved'}))).rejects.toMatchObject({status:409})
      expect(await run(tx=>tx.attendanceSession.findFirstOrThrow({where:{id:original.id}}))).toEqual(approved)
      expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:e.id}}))).toBe(3)
    } finally { await pool.$disconnect() }
    const results=await Promise.allSettled(Array.from({length:3},()=>run((tx,c)=>staff.save(tx,c,employee(`${randomUUID()}@test.invalid`)))))
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(2)
    await run((tx,c)=>staff.setActive(tx,c,e.id,false))
    expect(await tenants.list(person.id)).toMatchObject([{organisationId:b.id}])
  },30000)

  it('keeps credentials across edits, isolates owners, and retires deleted sites and abandoned credentials', async () => {
    const password = randomUUID()
    const db = app.get(Database), tenants = app.get(Tenants), server = app.getHttpServer()
    const owner = await db.user.create({ data: { fullName: 'Owner', status: 'ACTIVE', email: randomUUID()+'@test.invalid', passwordHash: await hashPassword(password) } })
    const org = await tenants.create(owner.id, 'Sites')
    const root = '/api/v1/organisations/'+org.id+'/workplaces'
    const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
    const login = await request(server).post('/api/v1/auth/login').set(headers).send({ email: owner.email, password }).expect(200)
    const auth = { ...headers, Cookie: login.headers['set-cookie'][0].split(';')[0] }
    const fields = { name: 'Market', address: 'Road', latitude: -13, longitude: 33, locationSource: 'MANUAL_MAP' }
    const created = (await request(server).post(root).set(auth).send(fields).expect(201)).body
    const path = root+'/'+created.id
    const pin = created.credentials.pin
    const run = <T>(work: (tx:Tx,c:Workspace)=>Promise<T>) => tenants.run(owner.id,org.id,work)
    const sites = app.get(Workplaces)
    await expect(run((tx,c)=>sites.remove(tx,{...c,role:'SUPERVISOR'},created.id))).rejects.toMatchObject({status:403})
    await expect(run((tx,c)=>sites.revealPin(tx,{...c,role:'EMPLOYEE'},created.id,password))).rejects.toMatchObject({status:403})
    await request(server).put(path).set(auth).send({...fields,name:'Renamed'}).expect(200)
    const read = (await request(server).get(path).set(auth).expect(200)).body
    expect(read.credentials.qrToken).toBe(created.credentials.qrToken)
    expect(read.credentials.pin).toBeUndefined()
    await request(server).post(path+'/reveal-pin').set(auth).send({password:'wrong'}).expect(403)
    const reveal = () => request(server).post(path+'/reveal-pin').set(auth).send({password})
    expect((await reveal().expect(200)).body.pin).toBe(pin)
    await request(server).post(path+'/credentials/qr').set(auth).expect(201)
    expect((await reveal().expect(200)).body.pin).toBe(pin)
    await run(tx=>tx.workplaceCredential.updateMany({where:{workplaceId:created.id},data:{pinCiphertext:null}}))
    expect((await reveal().expect(200)).body.pin).toBeNull()
    await request(server).delete(path).set(auth).expect(204)
    await request(server).get(path).set(auth).expect(404)
    await request(server).put(path).set(auth).send(fields).expect(404)
    await reveal().expect(404)
    await request(server).post(path+'/credentials/both').set(auth).expect(404)
    expect((await request(server).get(root).set(auth)).body).toEqual([])
    await request(server).post(root).set(auth).send(fields).expect(201)
    await request(server).post('/api/v1/auth/deactivate').set(auth).send({password}).expect(204)
    await db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${org.id},true)`
      expect(await tx.workplaceCredential.count({where:{organisationId:org.id,status:'ACTIVE'}})).toBe(0)
    })
  },30000)
})
