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
  it('protects credentials, invitation redemption, concurrent quota and unrelated memberships', async () => {
    const db=app.get(Database), tenants=app.get(Tenants), sites=app.get(Workplaces), staff=app.get(Employees)
    const password=randomUUID()
    const createUser=()=>db.user.create({data:{email:`${randomUUID()}@test.invalid`,fullName:'Test member',status:'ACTIVE',passwordHash:hash}})
    const hash=await hashPassword(password)
    const owner=await createUser(), person=await createUser()
    const a=await tenants.create(owner.id,'A'), b=await tenants.create(person.id,'B')
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.id,a.id,work)
    const w=await run((tx,c)=>sites.save(tx,c,{name:'Front',address:'Test',latitude:-13.95,longitude:33.78}))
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
    expect(context.body.employee.employmentStartDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(context.body.employee.employmentEndDate).toBe('2099-12-31T00:00:00.000Z')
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
    await run((tx,c)=>app.get(Schedules).save(tx,c,{...hours,endTime:'04:00'},schedule.id))
    expect(await snapshot()).toEqual(shifts)
    // Time-relative isolated fixture: the service still reads its clock from PostgreSQL.
    await run(tx=>tx.plannedShift.update({where:{id:shifts[0].id},data:{
      scheduledStartAt:new Date(Date.now()-3600_000),scheduledEndAt:new Date(Date.now()+3600_000),
    }}))
    const url=new URL(process.env.DATABASE_URL!)
    url.searchParams.set('connection_limit','4')
    const pool=new Database({datasourceUrl:url.href})
    const concurrent=new Tenants(pool), clock=app.get(Attendance)
    const submit=(input:AttemptInput)=>concurrent.run(person.id,a.id,(tx,c)=>clock.submit(tx,c,input))
    const input:AttemptInput={action:'CHECK_IN',clientRequestId:randomUUID(),credential:{method:'QR',token:w.credentials!.qrToken},
      location:{latitude:w.latitude,longitude:w.longitude,accuracyMetres:5,capturedAt:new Date().toISOString()}}
    try {
      expect(await submit({...input,clientRequestId:randomUUID(),location:{...input.location,longitude:0}})).toMatchObject({success:false,error:{code:'outside_boundary'}})
      expect(await submit({...input,clientRequestId:randomUUID(),location:{...input.location,capturedAt:'2020-01-01T00:00:00Z'}})).toMatchObject({verificationStatus:'REVIEW_REQUIRED'})
      const results=await Promise.all([submit(input),submit(input)])
      expect(results[0]).toEqual(results[1])
      expect(results[0]).toMatchObject({success:true,data:{attendanceStatus:'LATE'}})
      expect(await submit({...input,clientRequestId:randomUUID()})).toMatchObject({success:false,error:{code:'duplicate_check_in'}})
      await expect(submit({...input,location:{...input.location,accuracyMetres:8}})).rejects.toThrow()
      const pin=w.credentials!.pin!
      expect(await submit({...input,action:'CHECK_OUT',clientRequestId:randomUUID(),credential:{method:'PIN',pin,workplaceId:w.id}}))
        .toMatchObject({success:true,data:{record:{sessionStatus:'COMPLETED'}}})
      expect(await run(tx=>tx.attendanceSession.count({where:{employeeId:e.id}}))).toBe(1)
      expect(await run(tx=>tx.attendanceEvent.count({where:{employeeId:e.id}}))).toBe(2)
      // Phase 17: capture the original attendance record before any correction.
      const original=await run(tx=>tx.attendanceSession.findFirstOrThrow({where:{employeeId:e.id}}))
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
})
