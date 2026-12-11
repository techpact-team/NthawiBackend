import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { expectOpenApiResponse } from './openapi-response.helper'

it('reads the current roster for the organisation-local weekday without needing a planned shift', async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
  const app=await createApp()
  try {
    await app.init()
    const db=app.get(Database), tenants=app.get(Tenants), api=request(app.getHttpServer())
    const password=randomUUID()
    const owner=await db.user.create({data:{email:`${randomUUID()}@schedule.test`,fullName:'Roster owner',
      passwordHash:await hashPassword(password),status:'ACTIVE',emailVerifiedAt:new Date()}})
    const org=await tenants.create(owner.id,'Roster test'), other=await tenants.create(owner.id,'Other roster')
    const root=`/api/v1/organisations/${org.slug}`, otherRoot=`/api/v1/organisations/${other.id}`
    const run=<T>(work:(tx:Tx,c:Workspace)=>Promise<T>)=>tenants.run(owner.id,org.id,work)
    // At least one of these zones differs from the UTC date at any instant.
    const [{timezone,date,utcDate}]=await run(tx=>tx.$queryRaw<{timezone:string;date:Date;utcDate:Date}[]>`
      SELECT zone AS timezone,(now() AT TIME ZONE zone)::date AS date,(now() AT TIME ZONE 'UTC')::date AS "utcDate"
      FROM unnest(ARRAY['Pacific/Kiritimati','Etc/GMT+12']) AS zone
      WHERE (now() AT TIME ZONE zone)::date<>(now() AT TIME ZONE 'UTC')::date LIMIT 1`)
    expect(+date).not.toBe(+utcDate)
    await run(tx=>tx.organisation.update({where:{id:org.id},data:{timezone}}))
    const today=date.toISOString().slice(0,10), weekday=date.getUTCDay(), utcWeekday=utcDate.getUTCDay()
    const headers={Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}
    const login=async(email:string)=>{
      const result=await api.post('/api/v1/auth/login').set(headers).send({email,password}).expect(200)
      return {...headers,Cookie:result.headers['set-cookie'][0].split(';')[0]}
    }
    const employer=await login(owner.email)
    const hours={name:'Office hours',days:[weekday,utcWeekday],startTime:'08:00',endTime:'17:00',graceMinutes:10,breakMinutes:30}
    const schedule=(await api.post(`${root}/schedules`).set(employer).send(hours).expect(201)).body
    expectOpenApiResponse('SchedulesController_create',201,schedule)
    const foreign=(await api.post(`${otherRoot}/schedules`).set(employer).send(hours).expect(201)).body
    const employee={email:`${randomUUID()}@schedule.test`,fullName:'Roster employee',employeeCode:'ROSTER-1',position:'Staff',role:'employee'}
    await db.user.create({data:{email:employee.email,fullName:employee.fullName,passwordHash:owner.passwordHash,
      status:'ACTIVE',emailVerifiedAt:new Date()}})
    const unavailable = await api.post(`${root}/employees`).set(employer).send({...employee,scheduleId:foreign.id}).expect(409)
    expect(unavailable.body.error.code).toBe('SCHEDULE_UNAVAILABLE')
    const saved=(await api.post(`${root}/employees`).set(employer).send({...employee,scheduleId:schedule.id}).expect(201)).body
    expect(saved.scheduleId).toBe(schedule.id)
    const link=(await api.post(`${root}/employees/${saved.id}/activation-link`).set(employer).expect(201)).body.activationLink
    await api.post('/api/v1/auth/accept-invitation').set(headers)
      .send({token:new URL(link).searchParams.get('token'),password}).expect(204)
    const worker=await login(employee.email)
    const context=async()=>{
      const {body}=await api.get(`${root}/attendance/me/today`).set(worker).expect(200)
      expectOpenApiResponse('AttendanceController_context',200,body)
      expect(body).toMatchObject({date:today,organisation:{timezone},workplace:null,records:[],openSession:null})
      return body
    }
    expect(await context()).toMatchObject({employee:{id:saved.id,scheduleId:schedule.id},schedule:{id:schedule.id,name:hours.name},
      scheduleDay:{dayOfWeek:weekday,isRestDay:false,startTime:'08:00',endTime:'17:00',endsNextDay:false}})
    await api.get(`${otherRoot}/attendance/me/today`).set(worker).expect(403)
    await api.get(`${otherRoot}/schedules`).set(worker).expect(403)
    await api.delete(`${root}/schedules/${schedule.id}`).set(employer).expect(409)

    const override={dayOfWeek:weekday,startTime:'21:30',endTime:'05:15',breakMinutes:15}
    for (const dayOverrides of [[override,override],[{...override,dayOfWeek:(weekday+3)%7}],[null],
      [{...override,endTime:'21:40'}]]) {
      await api.put(`${root}/schedules/${schedule.id}`).set(employer).send({...hours,dayOverrides}).expect(400)
    }
    expect((await context()).schedule.version).toBe(schedule.version)
    await api.put(`${root}/schedules/${schedule.id}`).set(employer)
      .send({...hours,name:'Updated roster',startTime:'09:00',endTime:'14:00',dayOverrides:[override]}).expect(200)
    expect(await context()).toMatchObject({schedule:{name:'Updated roster',workingDays:expect.arrayContaining([
      {dayOfWeek:utcWeekday,startTime:'09:00',endTime:'14:00',endsNextDay:false,breakMinutes:30},
      {dayOfWeek:weekday,startTime:'21:30',endTime:'05:15',endsNextDay:true,breakMinutes:15},
    ])},scheduleDay:{dayOfWeek:weekday,isRestDay:false,startTime:'21:30',endTime:'05:15',endsNextDay:true}})
    const restDay={dayOfWeek:weekday,isRestDay:true,startTime:null,endTime:null,endsNextDay:false}
    await run(tx=>tx.scheduleDay.updateMany({where:{scheduleId:schedule.id,dayOfWeek:weekday},data:{isWorkingDay:false}}))
    expect(await context()).toMatchObject({schedule:{days:[utcWeekday]},scheduleDay:restDay})
    await api.put(`${root}/schedules/${schedule.id}`).set(employer).send({...hours,days:[utcWeekday]}).expect(200)
    expect(await context()).toMatchObject({schedule:{id:schedule.id},scheduleDay:restDay})

    await run(tx=>tx.workSchedule.update({where:{id:schedule.id},data:{status:'ARCHIVED'}}))
    expect(await context()).toMatchObject({employee:{scheduleId:schedule.id},schedule:null,scheduleDay:null})
    await api.put(`${root}/employees/${saved.id}`).set(employer).send({...employee,scheduleId:null}).expect(200)
    expect(await context()).toMatchObject({employee:{scheduleId:null},schedule:null,scheduleDay:null})
  } finally { await app.close() }
},60_000)

it('serves employee context and history from the same scoped records used by reports and CSV', async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
  const app = await createApp()
  try {
    await app.init()
    const db = app.get(Database), tenants = app.get(Tenants)
    const password = randomUUID(), passwordHash = await hashPassword(password)
    const makeUser = (name:string) => db.user.create({data:{email:`${randomUUID()}@employee-data.test`,fullName:name,passwordHash,
      status:'ACTIVE',emailVerifiedAt:new Date()}})
    const owner = await makeUser('Data Owner'), first = await makeUser('First Employee'), second = await makeUser('Second Employee')
    const org = await tenants.create(owner.id,'Employee data consistency')
    const run = <T>(work:(tx:Tx,c:Workspace)=>Promise<T>) => tenants.run(owner.id,org.id,work)
    const member1 = await run(tx=>tx.membership.create({data:{organisationId:org.id,userId:first.id,role:'EMPLOYEE'}}))
    const member2 = await run(tx=>tx.membership.create({data:{organisationId:org.id,userId:second.id,role:'EMPLOYEE'}}))
    const addEmployee = (membershipId:string,user:{id:string;email:string;fullName:string},employeeCode:string) => run(tx=>tx.employee.create({data:{
      organisationId:org.id,membershipId,employeeCode,fullName:user.fullName,email:user.email,position:'Staff',role:'employee',
      employmentStartDate:new Date('2000-01-01'),status:'active',
    }}))
    const employee1 = await addEmployee(member1.id,first,'DATA-1'), employee2 = await addEmployee(member2.id,second,'DATA-2')
    const site = await run((tx,c)=>app.get(Workplaces).save(tx,c,{name:'Data workplace',address:'Test',latitude:-13.95,longitude:33.78,locationSource:'MANUAL_MAP'}))
    const schedule = await run((tx,c)=>app.get(Schedules).save(tx,c,{name:'Data schedule',days:[0,1,2,3,4,5,6],
      startTime:'08:00',endTime:'17:00',graceMinutes:10,breakMinutes:30}))
    for (const employee of [employee1,employee2]) {
      await run(tx=>tx.employeeWorkplace.create({data:{organisationId:org.id,employeeId:employee.id,workplaceId:site.id,effectiveFrom:new Date('2000-01-01')}}))
      await run(tx=>tx.scheduleAssignment.create({data:{organisationId:org.id,employeeId:employee.id,scheduleId:schedule.id,effectiveFrom:new Date('2000-01-01')}}))
    }
    const dates = await run(tx=>tx.$queryRaw<{older:Date;newer:Date;today:Date}[]>`
      SELECT (now() AT TIME ZONE timezone)::date-3 AS older,(now() AT TIME ZONE timezone)::date-2 AS newer,
        (now() AT TIME ZONE timezone)::date AS today FROM organisations WHERE id=${org.id}::uuid`)
    const olderDate = dates[0].older, newerDate = dates[0].newer
    const olderKey = olderDate.toISOString().slice(0,10), newerKey = newerDate.toISOString().slice(0,10)
    const shift = async(employeeId:string,workDate:Date) => run(async tx=>{
      const [row] = await tx.$queryRaw<{start:Date;end:Date}[]>`
        SELECT (${workDate}::date+time '08:00') AT TIME ZONE 'Africa/Blantyre' AS start,
          (${workDate}::date+time '17:00') AT TIME ZONE 'Africa/Blantyre' AS end`
      return tx.plannedShift.create({data:{organisationId:org.id,employeeId,workplaceId:site.id,workDate,
        scheduledStartAt:row.start,scheduledEndAt:row.end,graceMinutes:10,plannedBreakMinutes:30,scheduleVersion:1,
        timezone:'Africa/Blantyre',status:'PLANNED'}})
    })
    const completedShift = await shift(employee1.id,olderDate), incompleteShift = await shift(employee1.id,newerDate), secondShift = await shift(employee2.id,olderDate)
    const completedStart = new Date(+completedShift.scheduledStartAt+5*60_000), completedEnd = new Date(+completedShift.scheduledStartAt+8*3600_000)
    const completedSeconds = Math.floor((+completedEnd-+completedStart)/1000)
    await run(tx=>tx.attendanceSession.create({data:{organisationId:org.id,employeeId:employee1.id,workplaceId:site.id,
      plannedShiftId:completedShift.id,workDate:olderDate,checkInAt:completedStart,checkOutAt:completedEnd,grossDurationSeconds:completedSeconds,
      minutesAfterStart:5,sessionStatus:'COMPLETED',arrivalStatus:'ON_TIME',departureStatus:'ON_TIME',recordVersion:2,
      checkInMethod:'QR',checkOutMethod:'QR'}}))
    await run(tx=>tx.attendanceSession.create({data:{organisationId:org.id,employeeId:employee1.id,workplaceId:site.id,
      plannedShiftId:incompleteShift.id,workDate:newerDate,checkInAt:new Date(+incompleteShift.scheduledStartAt+3*60_000),
      grossDurationSeconds:null,minutesAfterStart:3,sessionStatus:'INCOMPLETE',arrivalStatus:'ON_TIME',recordVersion:2,checkInMethod:'QR'}}))
    await run(tx=>tx.attendanceSession.create({data:{organisationId:org.id,employeeId:employee2.id,workplaceId:site.id,
      plannedShiftId:secondShift.id,workDate:olderDate,checkInAt:new Date(+secondShift.scheduledStartAt+30*60_000),
      checkOutAt:new Date(+secondShift.scheduledStartAt+8*3600_000),grossDurationSeconds:27_000,minutesAfterStart:30,
      sessionStatus:'COMPLETED',arrivalStatus:'LATE',departureStatus:'ON_TIME',recordVersion:2,checkInMethod:'PIN',checkOutMethod:'PIN'}}))

    const headers = {Origin:process.env.APP_ORIGIN!,'X-Nthawi-Request':'1'}
    const login = async(user:{email:string}) => {
      const response = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({email:user.email,password}).expect(200)
      return {...headers,Cookie:response.headers['set-cookie'][0].split(';')[0]}
    }
    const ownerHeaders = await login(owner), employeeHeaders = await login(first), secondHeaders = await login(second)
    const root = `/api/v1/organisations/${org.id}`
    const onboarding = await request(app.getHttpServer()).get(`${root}/onboarding`).set(ownerHeaders).expect(200)
    expect(onboarding.body.country).toBeNull()
    expect(onboarding.body.settings).toMatchObject({minGpsAccuracyMeters:null,notifyLateArrivals:null,
      notifyMissedCheckouts:null,notifyCorrectionRequests:null,dailySummaryEmail:null})
    const context = await request(app.getHttpServer()).get(`${root}/attendance/me/today`).set(employeeHeaders).expect(200)
    expect(context.body).toMatchObject({employee:{id:employee1.id},workplace:{id:site.id},schedule:{id:schedule.id},
      organisation:{attendanceSecurity:'required'},date:dates[0].today.toISOString().slice(0,10)})
    expect(context.body).toHaveProperty('records')
    expect(context.body).toHaveProperty('openSession')
    expect(context.body.records.every((row:{employeeId:string})=>row.employeeId===employee1.id)).toBe(true)

    const query = `from=${olderKey}&to=${newerKey}`
    const personal = await request(app.getHttpServer()).get(`${root}/attendance/me/history?${query}`).set(employeeHeaders).expect(200)
    expect(personal.body).toHaveLength(2)
    expect(personal.body.every((row:{employeeId:string})=>row.employeeId===employee1.id)).toBe(true)
    const completed = personal.body.find((row:{plannedShiftId:string})=>row.plannedShiftId===completedShift.id)
    const incomplete = personal.body.find((row:{plannedShiftId:string})=>row.plannedShiftId===incompleteShift.id)
    expect(completed).toMatchObject({reportDate:olderKey,sessionStatus:'COMPLETED',grossDurationSeconds:completedSeconds,
      checkIn:{at:completedStart.toISOString()},checkOut:{at:completedEnd.toISOString()}})
    expect(incomplete).toMatchObject({reportDate:newerKey,sessionStatus:'INCOMPLETE',grossDurationSeconds:null})
    expect(incomplete).not.toHaveProperty('checkOut')

    const personalSummary = await request(app.getHttpServer()).get(`${root}/dashboard/summary?${query}&employeeId=${employee1.id}`)
      .set(employeeHeaders).expect(200)
    expect(personalSummary.body).toMatchObject({expected:2,checkedIn:2,incomplete:1,checkedOut:1,grossDurationSeconds:completedSeconds})
    const employerSummary = await request(app.getHttpServer()).get(`${root}/dashboard/summary?${query}&employeeId=${employee1.id}`)
      .set(ownerHeaders).expect(200)
    expect(employerSummary.body).toEqual(personalSummary.body)
    const employerRows = await request(app.getHttpServer()).get(`${root}/attendance?${query}&employeeId=${employee1.id}`)
      .set(ownerHeaders).expect(200)
    expect(employerRows.body.map((row:{id:string})=>row.id).sort()).toEqual(personal.body.map((row:{id:string})=>row.id).sort())
    const trends = await request(app.getHttpServer()).get(`${root}/reports/attendance?${query}&employeeId=${employee1.id}`)
      .set(ownerHeaders).expect(200)
    expect(trends.body.reduce((sum:number,row:{grossDurationSeconds:number|null})=>sum+(row.grossDurationSeconds ?? 0),0))
      .toBe(completedSeconds)
    const csv = await request(app.getHttpServer()).get(`${root}/reports/export?${query}&employeeId=${employee1.id}`)
      .set(ownerHeaders).expect(200)
    expect(csv.text).toContain(olderKey)
    expect(csv.text).toContain(newerKey)
    expect(csv.text).toContain(completedStart.toISOString())
    expect(csv.text).toContain(completedEnd.toISOString())
    expect(csv.text).toContain(String(completedSeconds))
    const incompleteCsv = csv.text.split(/\r?\n/).find((line:string)=>line.includes(newerKey))
    expect(incompleteCsv?.endsWith(',"",""')).toBe(true)

    const secondHistory = await request(app.getHttpServer()).get(`${root}/attendance/me/history?${query}`).set(secondHeaders).expect(200)
    expect(secondHistory.body).toHaveLength(1)
    expect(secondHistory.body[0].employeeId).toBe(employee2.id)
    await request(app.getHttpServer()).get(`/api/v1/organisations/${randomUUID()}/attendance/me/history?${query}`)
      .set(employeeHeaders).expect(403)
  } finally { await app.close() }
},60_000)

it('uses organisation-local boundaries on today context and closes stale open sessions on check-in', async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
  const app = await createApp()
  try {
    await app.init()
    const db = app.get(Database), tenants = app.get(Tenants)
    const password = randomUUID(), passwordHash = await hashPassword(password)
    const owner = await db.user.create({ data: { email: `${randomUUID()}@ctx.test`, fullName: 'Owner', passwordHash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const worker = await db.user.create({ data: { email: `${randomUUID()}@ctx.test`, fullName: 'Worker', passwordHash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const org = await tenants.create(owner.id, 'Timezone Boundary Test')
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)

    // Pick a zone whose local midnight precedes UTC midnight (UTC+14 / UTC+2) and materialize a 00:30 local shift.
    await run(tx => tx.organisation.update({ where: { id: org.id }, data: { timezone: 'Pacific/Kiritimati', attendanceSecurity: 'optional' } }))
    const site = await run((tx, c) => app.get(Workplaces).save(tx, c, {
      name: 'Kiritimati Depot', address: 'Test', latitude: 1.98, longitude: -157.47, locationSource: 'MANUAL_MAP', timezone: 'Pacific/Kiritimati',
    }))
    const [{ today, priorDate, shiftStart, shiftEnd }] = await run(tx => tx.$queryRaw<{
      today: Date; priorDate: Date; shiftStart: Date; shiftEnd: Date
    }[]>`
      SELECT (now() AT TIME ZONE 'Pacific/Kiritimati')::date AS today,
        (now() AT TIME ZONE 'Pacific/Kiritimati')::date - 1 AS "priorDate",
        (((now() AT TIME ZONE 'Pacific/Kiritimati')::date + time '00:30') AT TIME ZONE 'Pacific/Kiritimati') AS "shiftStart",
        (((now() AT TIME ZONE 'Pacific/Kiritimati')::date + time '08:30') AT TIME ZONE 'Pacific/Kiritimati') AS "shiftEnd"`)
    const member = await run(tx => tx.membership.create({ data: { organisationId: org.id, userId: worker.id, role: 'EMPLOYEE' } }))
    const emp = await run(tx => tx.employee.create({ data: {
      organisationId: org.id, membershipId: member.id, employeeCode: 'TZ-1', fullName: worker.fullName, email: worker.email,
      position: 'Staff', role: 'employee', employmentStartDate: new Date('2000-01-01'), status: 'active',
    } }))
    await run(tx => tx.employeeWorkplace.create({ data: { organisationId: org.id, employeeId: emp.id, workplaceId: site.id, effectiveFrom: new Date('2000-01-01') } }))
    const priorShift = await run(tx => tx.plannedShift.create({ data: {
      organisationId: org.id, employeeId: emp.id, workplaceId: site.id, workDate: priorDate,
      scheduledStartAt: new Date(Date.now() - 8 * 3600_000), scheduledEndAt: new Date(Date.now() - 2 * 3600_000),
      graceMinutes: 10, plannedBreakMinutes: 30, scheduleVersion: 1, timezone: 'Pacific/Kiritimati', status: 'PLANNED',
    } }))
    const todayShift = await run(tx => tx.plannedShift.create({ data: {
      organisationId: org.id, employeeId: emp.id, workplaceId: site.id, workDate: today,
      scheduledStartAt: shiftStart, scheduledEndAt: shiftEnd,
      graceMinutes: 10, plannedBreakMinutes: 30, scheduleVersion: 1, timezone: 'Pacific/Kiritimati', status: 'PLANNED',
    } }))
    // Leave yesterday's open session stale (>90m past scheduledEndAt).
    const stale = await run(tx => tx.attendanceSession.create({ data: {
      organisationId: org.id, employeeId: emp.id, workplaceId: site.id, plannedShiftId: priorShift.id, workDate: priorDate,
      checkInAt: new Date(Date.now() - 8 * 3600_000), minutesAfterStart: 0, sessionStatus: 'OPEN', arrivalStatus: 'ON_TIME', checkInMethod: 'QR',
    } }))

    const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
    const login = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({ email: worker.email, password }).expect(200)
    const workerHeaders = { ...headers, Cookie: login.headers['set-cookie'][0].split(';')[0] }

    const ctx = await request(app.getHttpServer()).get(`/api/v1/organisations/${org.id}/attendance/me/today`).set(workerHeaders).expect(200)
    expect(ctx.body.records.some((r: { plannedShiftId: string }) => r.plannedShiftId === todayShift.id)).toBe(true)
    expect(ctx.body.openSession).toBeNull()

    // Check-in for a live shift closes the stale open session instead of rejecting with duplicate_check_in.
    await run(tx => tx.plannedShift.update({ where: { id: todayShift.id }, data: {
      scheduledStartAt: new Date(Date.now() - 1800_000), scheduledEndAt: new Date(Date.now() + 3600_000),
    } }))
    const attempt = await request(app.getHttpServer()).post(`/api/v1/organisations/${org.id}/attendance/attempts`).set(workerHeaders).send({
      clientRequestId: randomUUID(), action: 'CHECK_IN', credential: { method: 'QR', token: site.credentials!.qrToken },
      location: { latitude: site.latitude, longitude: site.longitude, accuracyMetres: 5, capturedAt: new Date().toISOString() },
    }).expect(201)
    expect(attempt.body).toMatchObject({ success: true, data: { action: 'CHECK_IN' } })
    expect((await run(tx => tx.attendanceSession.findUniqueOrThrow({ where: { id: stale.id } }))).sessionStatus).toBe('INCOMPLETE')
  } finally { await app.close() }
}, 60_000)
