import { randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { TOTP } from 'otpauth'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { AuthMail } from '../src/modules/auth/mail'
import { provisionAdmin } from '../src/modules/auth/provision-admin'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { generateShifts } from '../src/modules/schedules/shifts'
import { Notifications } from '../src/modules/operations/notifications'
import { registration } from './webauthn-fixture'
import { expectOpenApiResponse } from './openapi-response.helper'

describe('Phase 41 comprehensive production reliability and workforce lifecycle', () => {
  let app: INestApplication
  let db: Database
  let tenants: Tenants
  let mail: AuthMail

  const origin = process.env.APP_ORIGIN!
  const adminOrigin = process.env.ADMIN_ORIGIN!
  const headers = { Origin: origin, 'X-Nthawi-Request': '1' }
  const adminHeaders = { Origin: adminOrigin, 'X-Nthawi-Request': '1' }
  const mailpitBase = () => process.env.MAILPIT_TEST_URL ?? 'http://127.0.0.1:58025'

  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
    if (!adminOrigin) throw Error('Set ADMIN_ORIGIN')
    app = await createApp()
    await app.init()
    db = app.get(Database)
    tenants = app.get(Tenants)
    mail = app.get(AuthMail)
  })

  afterAll(async () => {
    await app?.close()
  })

  const employeeLimitSetting = process.env.EMPLOYEE_LIMIT_ENFORCED
  afterEach(() => {
    if (employeeLimitSetting === undefined) delete process.env.EMPLOYEE_LIMIT_ENFORCED
    else process.env.EMPLOYEE_LIMIT_ENFORCED = employeeLimitSetting
  })

  async function loginOrdinary(email: string, password: string) {
    const res = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({ email, password }).expect(200)
    return { ...headers, Cookie: res.headers['set-cookie'][0].split(';')[0] }
  }

  async function extractMailToken(to: string, subjectFragment?: string) {
    const query = new URLSearchParams({ query: subjectFragment ? `to:${to} subject:"${subjectFragment}"` : `to:${to}` })
    for (let i = 0; i < 30; i++) {
      await mail.deliver()
      const res = await fetch(`${mailpitBase()}/api/v1/search?${query}`)
      const data = await res.json() as { messages: { ID: string }[] }
      if (data.messages.length) {
        const msg = await (await fetch(`${mailpitBase()}/api/v1/message/${data.messages[0].ID}`)).json() as { Text: string }
        const match = /token=([\w.-]+)/.exec(msg.Text)
        if (match) return match[1]
      }
      await new Promise(r => setTimeout(r, 100))
    }
    throw Error(`Expected email to ${to} was not delivered to Mailpit`)
  }

  it('automatically generates sequential, concurrency-safe, non-reusable employee IDs per organisation', async () => {
    const server = app.getHttpServer()
    const password = randomUUID()
    const hash = await hashPassword(password)
    const ownerA = await db.user.create({ data: { email: `${randomUUID()}@auto-id.test`, fullName: 'Owner A', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const ownerB = await db.user.create({ data: { email: `${randomUUID()}@auto-id.test`, fullName: 'Owner B', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const orgA = await tenants.create(ownerA.id, 'Auto ID Org A')
    const orgB = await tenants.create(ownerB.id, 'Auto ID Org B')
    await tenants.run(ownerA.id, orgA.id, async tx => {
      const enterprise = await tx.subscriptionPlan.findFirstOrThrow({ where: { name: 'Enterprise', status: 'ACTIVE' } })
      await tx.subscription.update({ where: { organisationId: orgA.id }, data: { planId: enterprise.id } })
    })
    await tenants.run(ownerB.id, orgB.id, async tx => {
      const enterprise = await tx.subscriptionPlan.findFirstOrThrow({ where: { name: 'Enterprise', status: 'ACTIVE' } })
      await tx.subscription.update({ where: { organisationId: orgB.id }, data: { planId: enterprise.id } })
    })

    const hdrA = await loginOrdinary(ownerA.email, password)
    const hdrB = await loginOrdinary(ownerB.email, password)

    const firstA = await request(server).post(`/api/v1/organisations/${orgA.id}/employees`).set(hdrA)
      .send({ fullName: 'Emp One', email: `${randomUUID()}@emp.test`, position: 'Guard', role: 'employee' }).expect(201)
    expect(firstA.body.employeeCode).toBe('EMP-0001')
    expectOpenApiResponse('EmployeeController_create', 201, firstA.body)

    const concurrentA = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        request(server).post(`/api/v1/organisations/${orgA.id}/employees`).set(hdrA)
          .send({ fullName: `Concurrent A ${idx}`, email: `${randomUUID()}@emp.test`, position: 'Staff', role: 'employee' }).expect(201),
      ),
    )
    const concurrentB = await Promise.all(
      Array.from({ length: 3 }, (_, idx) =>
        request(server).post(`/api/v1/organisations/${orgB.id}/employees`).set(hdrB)
          .send({ fullName: `Concurrent B ${idx}`, email: `${randomUUID()}@emp.test`, position: 'Staff', role: 'employee' }).expect(201),
      ),
    )

    expect(concurrentA.map(r => r.body.employeeCode).sort()).toEqual(['EMP-0002', 'EMP-0003', 'EMP-0004', 'EMP-0005', 'EMP-0006'])
    expect(concurrentB.map(r => r.body.employeeCode).sort()).toEqual(['EMP-0001', 'EMP-0002', 'EMP-0003'])

    // Editing an employee cannot overwrite their generated employeeCode.
    const edited = await request(server).put(`/api/v1/organisations/${orgA.id}/employees/${firstA.body.id}`).set(hdrA)
      .send({ fullName: 'Emp One Updated', email: firstA.body.email, employeeCode: 'OVERWRITE-ATTEMPT', position: 'Senior Guard', role: 'employee' }).expect(200)
    expect(edited.body.employeeCode).toBe('EMP-0001')

    // Permanently remove EMP-0001 and verify EMP-0001 is never reused.
    await request(server).delete(`/api/v1/organisations/${orgA.id}/employees/${firstA.body.id}`).set(hdrA).expect(204)
    const nextA = await request(server).post(`/api/v1/organisations/${orgA.id}/employees`).set(hdrA)
      .send({ fullName: 'Emp Seven', email: `${randomUUID()}@emp.test`, position: 'Guard', role: 'employee' }).expect(201)
    expect(nextA.body.employeeCode).toBe('EMP-0007')
  }, 60_000)

  it('explains employee creation conflicts and replays one creation without consuming another slot', async () => {
    process.env.EMPLOYEE_LIMIT_ENFORCED = 'true' // Commercial enforcement; the pilot default suspends the limit.
    const server = app.getHttpServer()
    const password = randomUUID()
    const owner = await db.user.create({ data: { email: `${randomUUID()}@reliability.test`, fullName: 'Reliability Owner', passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const org = await tenants.create(owner.id, 'Creation reliability')
    const hdr = await loginOrdinary(owner.email, password)
    const path = `/api/v1/organisations/${org.id}/employees`
    const input = { fullName: 'Retry employee', email: `${randomUUID()}@reliability.test`, position: 'Staff', role: 'employee', clientRequestId: randomUUID() }
    const create = (body: object) => request(server).post(path).set(hdr).send(body)
    const invalid = await create({ ...input, workplaceId: randomUUID() }).expect(409)
    expect(invalid.body.error.code).toBe('WORKPLACE_UNAVAILABLE')
    const invalidSchedule = await create({ ...input, scheduleId: randomUUID() }).expect(409)
    expect(invalidSchedule.body.error.code).toBe('SCHEDULE_UNAVAILABLE')
    const [first, replay] = await Promise.all([create(input).expect(201), create(input).expect(201)])
    expect(first.body.id).toBe(replay.body.id)
    expect(first.body.employeeCode).toBe('EMP-0001')
    expect(first.body).not.toHaveProperty('createRequestId')
    expect(first.body).not.toHaveProperty('createRequestFingerprint')
    expectOpenApiResponse('EmployeeController_create', 201, first.body)
    expect((await create({ ...input, clientRequestId: randomUUID() }).expect(409)).body.error.code).toBe('EMPLOYEE_EMAIL_EXISTS')
    expect((await create({ ...input, fullName: 'Changed input' }).expect(409)).body.error.code).toBe('EMPLOYEE_REQUEST_CONFLICT')
    for (let i = 0; i < 2; i++) await create({ ...input, email: `${randomUUID()}@reliability.test`, clientRequestId: randomUUID() }).expect(201)
    expect((await create({ ...input, email: `${randomUUID()}@reliability.test`, clientRequestId: randomUUID() }).expect(409)).body.error.code).toBe('EMPLOYEE_LIMIT_REACHED')
    expect((await create(input).expect(201)).body.id).toBe(first.body.id)
    await request(server).delete(`${path}/${first.body.id}`).set(hdr).expect(204)
    expect((await create(input).expect(409)).body.error.code).toBe('EMPLOYEE_REQUEST_CONFLICT')
    expect((await create({ ...input, clientRequestId: randomUUID() }).expect(201)).body.employeeCode).toBe('EMP-0004')
  }, 60_000)

  it('fixes clock-in eligibility, schedule/workplace reassignment, overnight shifts, timezones, and distinguishable business errors', async () => {
    const server = app.getHttpServer()
    const password = randomUUID()
    const hash = await hashPassword(password)
    const owner = await db.user.create({ data: { email: `${randomUUID()}@sched.test`, fullName: 'Sched Owner', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const worker = await db.user.create({ data: { email: `${randomUUID()}@sched.test`, fullName: 'Sched Worker', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const org = await tenants.create(owner.id, 'Eligibility Test Org')
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)

    await run(tx => tx.organisation.update({ where: { id: org.id }, data: { attendanceSecurity: 'optional', timezone: 'Pacific/Kiritimati' } }))
    const ownerHdr = await loginOrdinary(owner.email, password)
    const root = `/api/v1/organisations/${org.id}`

    // Workplace in an earlier timezone than org (UTC-5 vs UTC+14) to verify assignment effective date consistency.
    const siteA = (await request(server).post(`${root}/workplaces`).set(ownerHdr).send({
      name: 'Site NY', address: '123 West St', latitude: 40.71, longitude: -74.0,
      locationSource: 'MANUAL_MAP', timezone: 'America/New_York',
    }).expect(201)).body
    const siteB = (await request(server).post(`${root}/workplaces`).set(ownerHdr).send({
      name: 'Site NY 2', address: '456 East St', latitude: 40.75, longitude: -73.98,
      locationSource: 'MANUAL_MAP', timezone: 'America/New_York',
    }).expect(201)).body

    // Create employee without schedule -> check missing_schedule_assignment.
    const emp = (await request(server).post(`${root}/employees`).set(ownerHdr).send({
      fullName: worker.fullName, email: worker.email, position: 'Operator', role: 'employee', workplaceId: siteA.id,
    }).expect(201)).body
    const link = (await request(server).post(`${root}/employees/${emp.id}/activation-link`).set(ownerHdr).expect(201)).body.activationLink
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(link).searchParams.get('token'), password }).expect(204)
    const workerHdr = await loginOrdinary(worker.email, password)

    const ctxNoSchedule = await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)
    expect(ctxNoSchedule.body.clockInEligibility).toMatchObject({ eligible: false, code: 'missing_schedule_assignment' })
    expectOpenApiResponse('AttendanceController_context', 200, ctxNoSchedule.body)

    const attempt = (site: typeof siteA) => request(server).post(`${root}/attendance/attempts`).set(workerHdr).send({
      clientRequestId: randomUUID(),
      action: 'CHECK_IN',
      credential: { method: 'QR', token: site.credentials.qrToken },
      location: { latitude: site.latitude, longitude: site.longitude, accuracyMetres: 5, capturedAt: new Date().toISOString() },
    }).expect(201)

    expect((await attempt(siteA)).body).toMatchObject({ success: false, error: { code: 'missing_schedule_assignment' } })

    // Determine site local day and weekday.
    const [{ siteDay, dow }] = await run(tx => tx.$queryRaw<{ siteDay: Date; dow: number }[]>`
      SELECT (clock_timestamp() AT TIME ZONE 'America/New_York')::date AS "siteDay",
        extract(dow FROM (clock_timestamp() AT TIME ZONE 'America/New_York')::date)::int AS dow`)
    const otherDow = (dow + 3) % 7

    // Assign schedule that only works on another weekday -> rest day => no_scheduled_shift.
    const restSchedule = (await request(server).post(`${root}/schedules`).set(ownerHdr).send({
      name: 'Other Day Only', days: [otherDow], startTime: '08:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 30,
    }).expect(201)).body
    await request(server).put(`${root}/employees/${emp.id}`).set(ownerHdr).send({
      fullName: worker.fullName, email: worker.email, position: 'Operator', role: 'employee', workplaceId: siteA.id, scheduleId: restSchedule.id,
    }).expect(200)

    const ctxRest = await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)
    expect(ctxRest.body.clockInEligibility).toMatchObject({ eligible: false, code: 'no_scheduled_shift' })
    expect((await attempt(siteA)).body).toMatchObject({ success: false, error: { code: 'no_scheduled_shift' } })

    // Assign all-day-of-week schedule starting in 4 hours -> clock_in_window_not_open,
    // then update schedule to an active live window and reassign workplace to Site B -> reconciles stale planned shift and accepts check-in!
    const [{ futureHm, liveStartHm, liveEndHm }] = await run(tx => tx.$queryRaw<{ futureHm: string; liveStartHm: string; liveEndHm: string }[]>`
      SELECT to_char((clock_timestamp() + interval '4 hours') AT TIME ZONE 'America/New_York', 'HH24:MI') AS "futureHm",
        to_char((clock_timestamp() - interval '30 minutes') AT TIME ZONE 'America/New_York', 'HH24:MI') AS "liveStartHm",
        to_char((clock_timestamp() + interval '4 hours') AT TIME ZONE 'America/New_York', 'HH24:MI') AS "liveEndHm"`)

    // Guard against midnight wrap for this test setup by checking if futureHm is still today; if past 20:00 NY, adjust directly on shift for window tests while testing schedule edit reconciliation.
    const dailySchedule = (await request(server).post(`${root}/schedules`).set(ownerHdr).send({
      name: 'Daily Shift', days: [0, 1, 2, 3, 4, 5, 6], startTime: '22:00', endTime: '06:00', graceMinutes: 15, breakMinutes: 30,
    }).expect(201)).body
    await request(server).put(`${root}/employees/${emp.id}`).set(ownerHdr).send({
      fullName: worker.fullName, email: worker.email, position: 'Operator', role: 'employee', workplaceId: siteA.id, scheduleId: dailySchedule.id,
    }).expect(200)

    // Pre-materialise a stale future shift at Site A, then reassign employee to Site B.
    await run(tx => generateShifts(tx, org.id, emp.id))
    await request(server).put(`${root}/employees/${emp.id}`).set(ownerHdr).send({
      fullName: worker.fullName, email: worker.email, position: 'Operator', role: 'employee', workplaceId: siteB.id, scheduleId: dailySchedule.id,
    }).expect(200)
    const afterReassign = await run(tx => tx.plannedShift.findMany({ where: { organisationId: org.id, employeeId: emp.id, workDate: { gte: siteDay } } }))
    expect(afterReassign.every(s => s.workplaceId === siteB.id)).toBe(true)

    // Verify clock_in_window_not_open & clock_in_window_closed on Site B.
    const todayShift = afterReassign.find(s => s.workDate.getTime() === siteDay.getTime())!
    await run(tx => tx.plannedShift.update({
      where: { id: todayShift.id },
      data: { scheduledStartAt: new Date(Date.now() + 4 * 3600_000), scheduledEndAt: new Date(Date.now() + 12 * 3600_000) },
    }))
    expect((await attempt(siteB)).body).toMatchObject({ success: false, error: { code: 'clock_in_window_not_open' } })
    expect((await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)).body.clockInEligibility)
      .toMatchObject({ eligible: false, code: 'clock_in_window_not_open' })

    await run(tx => tx.plannedShift.update({
      where: { id: todayShift.id },
      data: { scheduledStartAt: new Date(Date.now() - 8 * 3600_000), scheduledEndAt: new Date(Date.now() - 600_000) },
    }))
    expect((await attempt(siteB)).body).toMatchObject({ success: false, error: { code: 'clock_in_window_closed' } })

    // Verify active overnight shift check-in & check-out, and duplicate_check_in.
    void futureHm; void liveStartHm; void liveEndHm
    await run(tx => tx.plannedShift.update({
      where: { id: todayShift.id },
      data: { scheduledStartAt: new Date(Date.now() - 1800_000), scheduledEndAt: new Date(Date.now() + 3600_000) },
    }))
    expect((await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)).body.clockInEligibility)
      .toMatchObject({ eligible: true, action: 'CHECK_IN' })
    const checkedIn = await attempt(siteB)
    expect(checkedIn.body).toMatchObject({ success: true, data: { action: 'CHECK_IN' } })
    const blocked = await request(server).delete(`${root}/workplaces/${siteB.id}`).set(ownerHdr).expect(409)
    expect(blocked.body.error.code).toBe('WORKPLACE_IN_USE')
    expect((await attempt(siteB)).body).toMatchObject({ success: false, error: { code: 'duplicate_check_in' } })

    // Attempting check-in at Site A while assigned to Site B -> workplace_not_assigned.
    expect((await attempt(siteA)).body).toMatchObject({ success: false, error: { code: 'workplace_not_assigned' } })

    // Editing schedule after check-in must preserve the attended shift while updating future unattended shifts.
    const nextDayShift = afterReassign.find(s => s.workDate.getTime() > siteDay.getTime())!
    const beforeNextEnd = nextDayShift.scheduledEndAt
    await request(server).put(`${root}/schedules/${dailySchedule.id}`).set(ownerHdr).send({
      name: 'Daily Shift Updated', days: [0, 1, 2, 3, 4, 5, 6], startTime: '22:00', endTime: '05:00', graceMinutes: 15, breakMinutes: 30,
    }).expect(200)
    const preserved = await run(tx => tx.plannedShift.findUniqueOrThrow({ where: { id: todayShift.id } }))
    expect(preserved.scheduleVersion).toBe(1)
    const updatedFuture = await run(tx => tx.plannedShift.findUniqueOrThrow({ where: { id: nextDayShift.id } }))
    expect(updatedFuture.scheduleVersion).toBe(2)
    expect(updatedFuture.scheduledEndAt.getTime()).not.toBe(beforeNextEnd.getTime())

    // A future non-working day must not leave a stale planned shift.
    await request(server).put(`${root}/schedules/${dailySchedule.id}`).set(ownerHdr).send({
      name: 'Daily Shift Rest Day', days: [0, 1, 2, 3, 4, 5, 6].filter(day => day !== (dow + 1) % 7),
      startTime: '22:00', endTime: '05:00', graceMinutes: 15, breakMinutes: 30,
    }).expect(200)
    expect(await run(tx => tx.plannedShift.findUnique({ where: { id: nextDayShift.id } }))).toBeNull()
    expect(await run(tx => tx.plannedShift.findUniqueOrThrow({ where: { id: todayShift.id } }))).toEqual(preserved)
  }, 60_000)

  it('provides consistent dashboard analytics, working hours, trends, and role/tenant isolation', async () => {
    const server = app.getHttpServer()
    const password = randomUUID()
    const hash = await hashPassword(password)
    const owner = await db.user.create({ data: { email: `${randomUUID()}@analytics.test`, fullName: 'Analytics Owner', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const u1 = await db.user.create({ data: { email: `${randomUUID()}@analytics.test`, fullName: 'Worker One', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const u2 = await db.user.create({ data: { email: `${randomUUID()}@analytics.test`, fullName: 'Worker Two', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const outsider = await db.user.create({ data: { email: `${randomUUID()}@analytics.test`, fullName: 'Outsider', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })

    const org = await tenants.create(owner.id, 'Analytics Org')
    await tenants.create(outsider.id, 'Other Analytics Org')
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
    // This analytics fixture needs four employee records before deactivation.
    // Micro permits only three; keep quota enforcement and use an appropriate plan.
    await run(async tx => {
      const enterprise = await tx.subscriptionPlan.findFirstOrThrow({ where: { name: 'Enterprise', status: 'ACTIVE' } })
      await tx.subscription.update({ where: { organisationId: org.id }, data: { planId: enterprise.id } })
      await tx.organisation.update({ where: { id: org.id }, data: { attendanceSecurity: 'optional' } })
    })

    const site = await run((tx, c) => app.get(Workplaces).save(tx, c, {
      name: 'Main Depot', address: '1 Road', latitude: -13.95, longitude: 33.78, locationSource: 'MANUAL_MAP',
    }))
    const schedule = await run((tx, c) => app.get(Schedules).save(tx, c, {
      name: 'Day', days: [0, 1, 2, 3, 4, 5, 6], startTime: '08:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 30,
    }))
    const staff = app.get(Employees)
    const e1 = await run((tx, c) => staff.save(tx, c, { fullName: 'Worker One', email: u1.email, position: 'Staff', role: 'employee', workplaceId: site.id, scheduleId: schedule.id }))
    const e2 = await run((tx, c) => staff.save(tx, c, { fullName: 'Worker Two', email: u2.email, position: 'Staff', role: 'employee', workplaceId: site.id, scheduleId: schedule.id }))
    const eInvited = await run((tx, c) => staff.save(tx, c, { fullName: 'Invited Emp', email: `${randomUUID()}@analytics.test`, position: 'Staff', role: 'employee', workplaceId: site.id }))
    const eDeactivated = await run((tx, c) => staff.save(tx, c, { fullName: 'Deactivated Emp', email: `${randomUUID()}@analytics.test`, position: 'Staff', role: 'employee' }))
    await run((tx, c) => staff.setActive(tx, c, eDeactivated.id, false))

    for (const [emp, usr] of [[e1, u1], [e2, u2]] as const) {
      await run(async tx => {
        const m = await tx.membership.create({ data: { organisationId: org.id, userId: usr.id, role: 'EMPLOYEE' } })
        await tx.employee.update({ where: { id: emp.id }, data: { status: 'active', membershipId: m.id } })
      })
    }

    const [{ d1, d2 }] = await run(tx => tx.$queryRaw<{ d1: Date; d2: Date }[]>`
      SELECT (clock_timestamp() AT TIME ZONE timezone)::date - 4 AS d1,
        (clock_timestamp() AT TIME ZONE timezone)::date - 3 AS d2
      FROM organisations WHERE id=${org.id}::uuid`)

    const mkShift = (empId: string, d: Date) => run(async tx => {
      const [{ start, end }] = await tx.$queryRaw<{ start: Date; end: Date }[]>`
        SELECT (${d}::date + time '08:00') AT TIME ZONE 'Africa/Blantyre' AS start,
          (${d}::date + time '17:00') AT TIME ZONE 'Africa/Blantyre' AS end`
      return tx.plannedShift.create({
        data: {
          organisationId: org.id, employeeId: empId, workplaceId: site.id, workDate: d,
          scheduledStartAt: start, scheduledEndAt: end, graceMinutes: 10, plannedBreakMinutes: 30,
          scheduleVersion: 1, timezone: 'Africa/Blantyre', status: 'PLANNED',
        },
      })
    })
    const s1 = await mkShift(e1.id, d1)
    const s2 = await mkShift(e2.id, d1)
    await mkShift(e1.id, d2) // absent shift for e1 on d2

    await run(tx => tx.attendanceSession.create({
      data: {
        organisationId: org.id, employeeId: e1.id, workplaceId: site.id, plannedShiftId: s1.id, workDate: d1,
        checkInAt: s1.scheduledStartAt, checkOutAt: new Date(+s1.scheduledStartAt + 8 * 3600_000),
        grossDurationSeconds: 28800, minutesAfterStart: 0, sessionStatus: 'COMPLETED', arrivalStatus: 'ON_TIME',
        departureStatus: 'ON_TIME', recordVersion: 2, checkInMethod: 'QR', checkOutMethod: 'QR',
      },
    }))
    await run(tx => tx.attendanceSession.create({
      data: {
        organisationId: org.id, employeeId: e2.id, workplaceId: site.id, plannedShiftId: s2.id, workDate: d1,
        checkInAt: new Date(+s2.scheduledStartAt + 25 * 60_000), grossDurationSeconds: null,
        minutesAfterStart: 25, sessionStatus: 'INCOMPLETE', arrivalStatus: 'LATE',
        recordVersion: 2, checkInMethod: 'QR',
      },
    }))

    const ownerHdr = await loginOrdinary(owner.email, password)
    const outsiderHdr = await loginOrdinary(outsider.email, password)
    const workerHdr = await loginOrdinary(u1.email, password)
    const from = d1.toISOString().slice(0, 10)
    // Use only the seeded historical shifts. Register.rows materialises today's
    // shifts, whose attendance status changes with the actual server clock.
    const to = d2.toISOString().slice(0, 10)
    const root = `/api/v1/organisations/${org.id}`

    const [summaryRes, analyticsRes] = await Promise.all([
      request(server).get(`${root}/dashboard/summary?from=${from}&to=${to}`).set(ownerHdr).expect(200),
      request(server).get(`${root}/dashboard/analytics?from=${from}&to=${to}`).set(ownerHdr).expect(200),
    ])
    expectOpenApiResponse('ReportsController_analytics', 200, analyticsRes.body)

    expect(analyticsRes.body.workforce).toMatchObject({
      total: 4, active: 2, invited: 1, awaitingActivation: 1, deactivated: 1,
    })
    expect(summaryRes.body).toMatchObject({
      expected: 3, checkedIn: 2, onTime: 1, late: 1, absent: 1,
      overdue: 0, notYet: 0, checkedOut: 1, incomplete: 1,
    })
    expect(analyticsRes.body.attendance).toMatchObject({
      ...summaryRes.body,
      missingClockOuts: summaryRes.body.incomplete,
      absentEmployees: 1,
      lateEmployees: 1,
    })
    expect(analyticsRes.body.workingHours).toMatchObject({
      completedSessions: 1,
      incompleteSessions: 1,
      totalCompletedSeconds: 28800,
      totalCompletedHours: 8,
      averageCompletedSeconds: 28800,
      averageCompletedHours: 8,
    })
    expect(analyticsRes.body.trends.daily.length).toBeGreaterThanOrEqual(2)
    expect(analyticsRes.body.trends.weekly.length).toBeGreaterThanOrEqual(1)
    expect(analyticsRes.body.trends.monthly.length).toBeGreaterThanOrEqual(1)

    // Cross-tenant isolation and self-scoped employee view.
    await request(server).get(`${root}/dashboard/analytics?from=${from}&to=${to}`).set(outsiderHdr).expect(403)
    const empAnalytics = await request(server).get(`${root}/dashboard/analytics?from=${from}&to=${to}`).set(workerHdr).expect(200)
    expect(empAnalytics.body.workforce.total).toBe(1)
    expect(empAnalytics.body.workingHours.byEmployee).toHaveLength(1)
    expect(empAnalytics.body.workingHours.byEmployee[0].employeeId).toBe(e1.id)
    void eInvited
  }, 60_000)

  it('handles correction request idempotency, device status redaction, and employee deactivation vs permanent removal with global identity protection', async () => {
    const server = app.getHttpServer()
    const password = randomUUID()
    const hash = await hashPassword(password)
    const owner = await db.user.create({ data: { email: `${randomUUID()}@life.test`, fullName: 'Owner', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const otherOwner = await db.user.create({ data: { email: `${randomUUID()}@life.test`, fullName: 'Other Owner', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const worker = await db.user.create({ data: { email: `${randomUUID()}@life.test`, fullName: 'Multi Org Worker', passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })

    const org = await tenants.create(owner.id, 'Lifecycle Primary Org')
    const unrelatedOrg = await tenants.create(otherOwner.id, 'Unrelated Org')
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)

    const site = await run((tx, c) => app.get(Workplaces).save(tx, c, {
      name: 'Main Site', address: '1 Ave', latitude: -13.95, longitude: 33.78, locationSource: 'MANUAL_MAP',
    }))
    const schedule = await run((tx, c) => app.get(Schedules).save(tx, c, {
      name: 'Shift', days: [0, 1, 2, 3, 4, 5, 6], startTime: '08:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 30,
    }))

    // Link worker to unrelatedOrg too.
    await tenants.run(otherOwner.id, unrelatedOrg.id, async tx => {
      const m = await tx.membership.create({ data: { organisationId: unrelatedOrg.id, userId: worker.id, role: 'EMPLOYEE' } })
      await tx.employee.create({ data: { organisationId: unrelatedOrg.id, membershipId: m.id, employeeCode: 'UNREL-1', fullName: worker.fullName, email: worker.email, position: 'Staff', status: 'active' } })
    })

    const ownerHdr = await loginOrdinary(owner.email, password)
    const root = `/api/v1/organisations/${org.id}`
    const emp = (await request(server).post(`${root}/employees`).set(ownerHdr).send({
      fullName: worker.fullName, email: worker.email, position: 'Guard', role: 'employee', workplaceId: site.id, scheduleId: schedule.id,
    }).expect(201)).body
    const link = (await request(server).post(`${root}/employees/${emp.id}/activation-link`).set(ownerHdr).expect(201)).body.activationLink
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(link).searchParams.get('token'), password }).expect(204)

    const workerHdr = await loginOrdinary(worker.email, password)

    // 1. Device registration status progression + redaction.
    const statusReq = () => request(server).get(`${root}/attendance/security/status`).set(workerHdr).expect(200)
    const sRequired = await statusReq()
    expect(sRequired.body).toMatchObject({ status: 'required', deviceRequired: true, canClockInWithDevice: false })
    expect(sRequired.body).not.toHaveProperty('id')
    expect(sRequired.body).not.toHaveProperty('credentialId')
    expectOpenApiResponse('AttendanceSecurityController_status', 200, sRequired.body)

    const { registrationCode } = (await request(server).post(`${root}/attendance/security/employees/${emp.id}/registration-code`)
      .set(ownerHdr).send({ identityVerified: true }).expect(201)).body
    expect((await statusReq()).body.status).toBe('pending')

    const regOpts = (await request(server).post(`${root}/attendance/security/registration/options`).set(workerHdr).send({ registrationCode }).expect(201)).body
    const enrolled = registration(regOpts.challenge, origin, new URL(origin).hostname)
    const pendingCred = (await request(server).post(`${root}/attendance/security/registration`).set(workerHdr).send(enrolled.input).expect(201)).body
    expect((await statusReq()).body.status).toBe('pending')

    await request(server).post(`${root}/attendance/security/credentials/${pendingCred.id}/review`).set(ownerHdr).send({ decision: 'approve' }).expect(201)
    const ctxReg = await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)
    expect(ctxReg.body.deviceRegistration).toMatchObject({ status: 'registered', canClockInWithDevice: true, approvedDeviceReference: pendingCred.attendanceDeviceId })
    expect(ctxReg.body.credentials[0].approvedBy).toBeNull()

    // 2. Correction request idempotency (explicit clientRequestId + implicit identical concurrent retry).
    await run(tx => generateShifts(tx, org.id, emp.id))
    const shift = await run(tx => tx.plannedShift.findFirstOrThrow({ where: { organisationId: org.id, employeeId: emp.id }, orderBy: { workDate: 'asc' } }))
    const workDate = shift.workDate.toISOString().slice(0, 10)
    await run(tx => tx.plannedShift.update({ where: { id: shift.id }, data: { scheduledStartAt: new Date(Date.now() - 4 * 3600_000), scheduledEndAt: new Date(Date.now() + 4 * 3600_000) } }))

    const reqKey = randomUUID()
    const corrBody = {
      date: workDate, type: 'missed_check_in', reason: 'Forgot badge on morning entry',
      proposedCheckIn: new Date(Date.now() - 3 * 3600_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: shift.timezone }),
      clientRequestId: reqKey,
    }
    const [c1, c2] = await Promise.all([
      request(server).post(`${root}/corrections`).set(workerHdr).send(corrBody).expect(201),
      request(server).post(`${root}/corrections`).set(workerHdr).send(corrBody).expect(201),
    ])
    expect(c1.body.id).toBe(c2.body.id)
    expect(await run(tx => tx.attendanceCorrection.count({ where: { organisationId: org.id, employeeId: emp.id } }))).toBe(1)
    expect(await run(tx => tx.outboxEvent.count({ where: { organisationId: org.id, kind: 'correction.submitted', resourceId: c1.body.id } }))).toBe(1)

    await run((tx, c) => app.get(Notifications).process(tx, c.organisationId))
    expect(await run(tx => tx.notification.count({ where: { organisationId: org.id, kind: 'correction.submitted' } }))).toBe(1)

    expect(c1.body.history[0].actorName).toBe(worker.fullName)
    const inbox = await request(server).get(`${root}/notifications`).set(ownerHdr).expect(200)
    expect(inbox.body).toContainEqual(expect.objectContaining({ correctionId: c1.body.id, title: 'Correction submitted',
      body: expect.stringContaining(worker.fullName) }))

    // Conflicting payload with same clientRequestId -> 409 CORRECTION_REQUEST_CONFLICT.
    const conflict = await request(server).post(`${root}/corrections`).set(workerHdr).send({ ...corrBody, reason: 'Different correction reason' }).expect(409)
    expect(conflict.body.error.code).toBe('CORRECTION_REQUEST_CONFLICT')

    // Dependency check: permanent removal is blocked while a pending correction exists!
    const blockedRemove = await request(server).delete(`${root}/employees/${emp.id}`).set(ownerHdr).expect(409)
    expect(blockedRemove.body.error.code).toBe('EMPLOYEE_HAS_ACTIVE_DEPENDENCIES')

    // Approve correction so employee has historical attendance & audit records.
    await request(server).post(`${root}/corrections/${c1.body.id}/review`).set(ownerHdr).send({ decision: 'approved', note: 'Verified' }).expect(201)

    // The approved missed check-in creates an open attendance session. Removal
    // must remain blocked until the checkout is recorded.
    expect(await run(tx => tx.attendanceSession.findFirstOrThrow({ where: { employeeId: emp.id } })))
      .toMatchObject({ sessionStatus: 'OPEN' })
    const blockedOpen = await request(server).delete(`${root}/employees/${emp.id}`).set(ownerHdr).expect(409)
    expect(blockedOpen.body.error.code).toBe('EMPLOYEE_HAS_ACTIVE_DEPENDENCIES')
    const checkoutCorrection = await request(server).post(`${root}/corrections`).set(workerHdr).send({
      date: workDate, type: 'incorrect_record', reason: 'Record the verified departure time',
      proposedCheckOut: new Date(Date.now() - 3600_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: shift.timezone }),
      clientRequestId: randomUUID(),
    }).expect(201)
    await request(server).post(`${root}/corrections/${checkoutCorrection.body.id}/review`).set(ownerHdr)
      .send({ decision: 'approved', note: 'Checkout verified' }).expect(201)
    expect(await run(tx => tx.attendanceSession.findFirstOrThrow({ where: { employeeId: emp.id } })))
      .toMatchObject({ sessionStatus: 'COMPLETED' })

    // 3. Deactivation revokes org access and credentials without touching unrelated orgs, and reactivation keeps credential revoked.
    await request(server).patch(`${root}/employees/${emp.id}/status`).set(ownerHdr).send({ active: false }).expect(200)
    await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(403)
    await request(server).get(`/api/v1/organisations/${unrelatedOrg.id}/attendance/me/today`).set(workerHdr).expect(200)

    const reactivated = await request(server).patch(`${root}/employees/${emp.id}/status`).set(ownerHdr).send({ active: true }).expect(200)
    expect(reactivated.body).toMatchObject({ status: 'active', attendanceRegistrationState: 'revoked', attendanceReady: false })

    // 4. Permanent removal anonymises PII, preserves historical attendance & employeeCode, releases org email for reuse, and leaves global identity intact.
    await request(server).delete(`${root}/employees/${emp.id}`).set(ownerHdr).expect(204)
    await request(server).get(`${root}/employees/${emp.id}`).set(ownerHdr).expect(404)
    await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(403)
    await request(server).get(`/api/v1/organisations/${unrelatedOrg.id}/attendance/me/today`).set(workerHdr).expect(200)

    const archivedRow = await run(tx => tx.employee.findUniqueOrThrow({ where: { id: emp.id } }))
    expect(archivedRow.status).toBe('removed')
    expect(archivedRow.email).toBeNull()
    expect(archivedRow.employeeCode).toBe(emp.employeeCode)
    expect(await run(tx => tx.attendanceSession.count({ where: { employeeId: emp.id } }))).toBe(1)

    // Re-onboard the same email in the same organisation!
    const rehired = (await request(server).post(`${root}/employees`).set(ownerHdr).send({
      fullName: 'Rehired Worker', email: worker.email, position: 'Supervisor', role: 'employee',
    }).expect(201)).body
    expect(rehired.employeeCode).not.toBe(emp.employeeCode)
    const rehireLink = (await request(server).post(`${root}/employees/${rehired.id}/activation-link`).set(ownerHdr).expect(201)).body.activationLink
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(rehireLink).searchParams.get('token'), password }).expect(204)
    await request(server).get(`${root}/attendance/me/today`).set(workerHdr).expect(200)
  }, 60_000)

  it('supports Super Admin bootstrap, invitation onboarding, MFA recovery, status management, and transactional email guarantees', async () => {
    const server = app.getHttpServer()
    const appUrl = new URL(process.env.DATABASE_URL!)
    const migUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '')
    if (!['nthawi_migrate', 'worksure_migrate'].includes(migUrl.username)
      || !['postgresql:', 'postgres:'].includes(migUrl.protocol)
      || migUrl.host !== appUrl.host || migUrl.pathname !== appUrl.pathname
      || !migUrl.pathname.endsWith('_test')) {
      throw Error('Admin bootstrap cleanup requires the migration login for the same isolated test database')
    }

    // Cleanup is test setup, not an application capability. Keep DELETE
    // unavailable to the runtime role and use the migration role only here.
    const fixtureDb = new Database({ datasourceUrl: migUrl.href })
    try {
      await fixtureDb.$transaction(async tx => {
        await tx.platformAdminInvitation.deleteMany({})
        await tx.platformAdmin.deleteMany({})
      })
    } finally {
      await fixtureDb.$disconnect()
    }

    // The application role must be able to record invitation provenance during
    // enrolment, but must not acquire broad administrator mutation privileges.
    const [privileges] = await db.$queryRaw<{
      updateInviter: boolean; updateUserId: boolean; deleteAdmin: boolean; deleteInvitation: boolean
    }[]>`
      SELECT
        has_column_privilege(current_user, 'public.platform_admins', 'invited_by', 'UPDATE') AS "updateInviter",
        has_column_privilege(current_user, 'public.platform_admins', 'user_id', 'UPDATE') AS "updateUserId",
        has_table_privilege(current_user, 'public.platform_admins', 'DELETE') AS "deleteAdmin",
        has_table_privilege(current_user, 'public.platform_admin_invitations', 'DELETE') AS "deleteInvitation"`
    expect(privileges).toEqual({
      updateInviter: true, updateUserId: false, deleteAdmin: false, deleteInvitation: false,
    })

    const bootstrapEmail = `${randomUUID()}@admin.test`
    await provisionAdmin({
      MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
      CREDENTIAL_KEY: process.env.CREDENTIAL_KEY!,
      ADMIN_ORIGIN: adminOrigin,
      ADMIN_MFA_ACTION: 'bootstrap',
      ADMIN_EMAIL: bootstrapEmail,
      ADMIN_FULL_NAME: 'Bootstrap Super Admin',
    })

    const bootstrapToken = await extractMailToken(bootstrapEmail, 'Nthawi Platform Super Admin')
    const preview = await request(server).post('/api/v1/platform/auth/invitations/preview').set(adminHeaders).send({ token: bootstrapToken }).expect(200)
    expect(preview.body).toMatchObject({ email: bootstrapEmail, kind: 'bootstrap', status: 'pending' })
    expectOpenApiResponse('PlatformAuthController_previewInvitation', 200, preview.body)

    const adminPassword = randomUUID()
    const enrol = await request(server).post('/api/v1/platform/auth/invitations/enrol').set(adminHeaders)
      .send({ token: bootstrapToken, password: adminPassword }).expect(200)
    expect(enrol.body.otpauthUri).toContain('otpauth://totp/')
    expectOpenApiResponse('PlatformAuthController_enrolInvitation', 200, enrol.body)

    const genOtp = (secret: string, offsetMs = 0) => new TOTP({ secret }).generate({ timestamp: Date.now() + offsetMs })
    const activateOtp = genOtp(enrol.body.secret)
    const activated = await request(server).post('/api/v1/platform/auth/invitations/activate').set(adminHeaders)
      .send({ token: bootstrapToken, otp: activateOtp }).expect(200)
    expect(activated.body.status).toBe('ACTIVE')
    expectOpenApiResponse('PlatformAuthController_activateInvitation', 200, activated.body)
    expect(await db.platformAdmin.findUniqueOrThrow({
      where: { id: activated.body.id }, select: { invitedBy: true, status: true },
    })).toEqual({ invitedBy: null, status: 'ACTIVE' })

    // Bootstrap cannot run once an active Super Admin exists.
    await expect(provisionAdmin({
      MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
      CREDENTIAL_KEY: process.env.CREDENTIAL_KEY!,
      ADMIN_ORIGIN: adminOrigin,
      ADMIN_MFA_ACTION: 'bootstrap',
      ADMIN_EMAIL: `${randomUUID()}@admin.test`,
    })).rejects.toThrow()

    // Same TOTP counter used at activation cannot be replayed at login; use next window or distinct counter.
    const nextOtp = genOtp(enrol.body.secret, 30_000)
    await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: bootstrapEmail, password: adminPassword, otp: activateOtp }).expect(401)
    // Wait or advance counter manually if testing in same 30s window without sleeping 30s:
    await db.platformAdmin.update({ where: { id: activated.body.id }, data: { lastCounter: -1n } })
    const loginRes = await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: bootstrapEmail, password: adminPassword, otp: activateOtp }).expect(200)
    const adminCookie = loginRes.headers['set-cookie'][0].split(';')[0]
    const adminHdr = { ...adminHeaders, Cookie: adminCookie }
    void nextOtp

    // Ordinary user cannot access platform routes.
    const ordUser = await db.user.create({ data: { email: `${randomUUID()}@ord.test`, fullName: 'Ord', passwordHash: await hashPassword(adminPassword), status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const ordHdr = await loginOrdinary(ordUser.email, adminPassword)
    await request(server).get('/api/v1/platform/admins').set({ ...adminHeaders, Cookie: ordHdr.Cookie.replace('ws_session', 'ws_admin_session') }).expect(401)

    // Last operational Super Admin cannot be suspended or self-deactivated.
    await request(server).patch(`/api/v1/platform/admins/${activated.body.id}/status`).set(adminHdr).send({ status: 'SUSPENDED' }).expect(403)
    await request(server).post('/api/v1/auth/deactivate').set(await loginOrdinary(bootstrapEmail, adminPassword)).send({ password: adminPassword }).expect(409)

    // Invite second Super Admin, complete lifecycle, then suspend and verify revocation.
    const secondEmail = `${randomUUID()}@admin2.test`
    const invite2 = await request(server).post('/api/v1/platform/admins/invitations').set(adminHdr)
      .send({ email: secondEmail, fullName: 'Second Admin' }).expect(201)
    expectOpenApiResponse('PlatformController_inviteAdmin', 201, invite2.body)

    const token2 = await extractMailToken(secondEmail, 'Nthawi Platform Super Admin')
    const enrol2 = await request(server).post('/api/v1/platform/auth/invitations/enrol').set(adminHeaders)
      .send({ token: token2, password: adminPassword }).expect(200)
    const otp2 = genOtp(enrol2.body.secret)
    const activated2 = await request(server).post('/api/v1/platform/auth/invitations/activate').set(adminHeaders)
      .send({ token: token2, otp: otp2 }).expect(200)
    expect(await db.platformAdmin.findUniqueOrThrow({
      where: { id: activated2.body.id }, select: { invitedBy: true, status: true },
    })).toEqual({ invitedBy: activated.body.userId, status: 'ACTIVE' })

    await db.platformAdmin.update({ where: { id: activated2.body.id }, data: { lastCounter: -1n } })
    const login2 = await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: secondEmail, password: adminPassword, otp: otp2 }).expect(200)
    const admin2Cookie = login2.headers['set-cookie'][0].split(';')[0]

    // Password recovery on platform requires BOTH token AND valid unused TOTP code!
    await request(server).post('/api/v1/platform/auth/forgot-password').set(adminHeaders).send({ email: secondEmail }).expect(202)
    const resetToken = await extractMailToken(secondEmail, 'Reset your Nthawi Platform Admin password')
    const newAdminPassword = randomUUID()
    // Wrong OTP -> 401 and token remains usable!
    await request(server).post('/api/v1/platform/auth/reset-password').set(adminHeaders)
      .send({ token: resetToken, password: newAdminPassword, otp: '000000' }).expect(401)
    // Valid unused OTP -> 204 and revokes existing admin2 session!
    await db.platformAdmin.update({ where: { id: activated2.body.id }, data: { lastCounter: -1n } })
    await request(server).post('/api/v1/platform/auth/reset-password').set(adminHeaders)
      .send({ token: resetToken, password: newAdminPassword, otp: otp2 }).expect(204)
    await request(server).get('/api/v1/platform/auth/me').set({ ...adminHeaders, Cookie: admin2Cookie }).expect(401)

    // Suspend second admin -> cannot login even with valid password and OTP.
    await request(server).patch(`/api/v1/platform/admins/${activated2.body.id}/status`).set(adminHdr).send({ status: 'SUSPENDED' }).expect(200)
    await db.platformAdmin.update({ where: { id: activated2.body.id }, data: { lastCounter: -1n } })
    await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: secondEmail, password: newAdminPassword, otp: otp2 }).expect(401)

    // Check mail status summary & verify already-verified registration does not queue activation emails.
    const mailCountBefore = await db.authMail.count()
    await request(server).post('/api/v1/auth/register').set(headers)
      .send({ fullName: 'Ord', email: ordUser.email, password: adminPassword }).expect(202)
    expect(await db.authMail.count()).toBe(mailCountBefore)

    const mailStatus = await request(server).get('/api/v1/platform/mail/status').set(adminHdr).expect(200)
    expect(mailStatus.body).toMatchObject({ providerAcceptanceOnly: true, confirmedDeliverySupported: false })
    expectOpenApiResponse('PlatformController_mailStatus', 200, mailStatus.body)

    const auditLogs = await request(server).get('/api/v1/platform/audit-logs').set(adminHdr).expect(200)
    expect(auditLogs.body.some((a: { action: string }) => a.action === 'admin_activated')).toBe(true)
    expectOpenApiResponse('PlatformController_auditLogs', 200, auditLogs.body)
  }, 120_000)
})
