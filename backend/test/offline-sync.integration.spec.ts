import { randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { expectStrictOpenApiResponse } from './openapi-response.helper'

// Attendance-attempt idempotency and the supported offline model (Model B):
// offline captures are submitted as correction requests, never as attendance.
describe('attendance idempotency and offline correction synchronisation', () => {
  let app: INestApplication
  let db: Database
  let tenants: Tenants
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }

  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
    app = await createApp()
    await app.init()
    db = app.get(Database)
    tenants = app.get(Tenants)
  })
  afterAll(async () => { await app?.close() })

  async function login(email: string, password: string) {
    const res = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({ email, password }).expect(200)
    return { ...headers, Cookie: res.headers['set-cookie'][0].split(';')[0] }
  }

  /** An organisation (optional device policy) with a Blantyre workplace and active employees. */
  async function fixture(label: string, workers = 1) {
    const server = app.getHttpServer()
    const password = randomUUID()
    const hash = await hashPassword(password)
    const owner = await db.user.create({ data: { email: `${randomUUID()}@offline.test`, fullName: `${label} Owner`, passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const org = await tenants.create(owner.id, `${label} Org`)
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
    await run(tx => tx.organisation.update({ where: { id: org.id }, data: { attendanceSecurity: 'optional' } }))
    const ownerHdr = await login(owner.email, password)
    const root = `/api/v1/organisations/${org.id}`
    const site = (await request(server).post(`${root}/workplaces`).set(ownerHdr).send({
      name: 'Blantyre Depot', address: '1 Road', latitude: -15.7861, longitude: 35.0058, locationSource: 'MANUAL_MAP', timezone: 'Africa/Blantyre',
    }).expect(201)).body
    const people = []
    for (let i = 0; i < workers; i++) {
      const user = await db.user.create({ data: { email: `${randomUUID()}@offline.test`, fullName: `${label} Worker ${i}`, passwordHash: hash, status: 'ACTIVE', emailVerifiedAt: new Date() } })
      const employee = (await request(server).post(`${root}/employees`).set(ownerHdr).send({
        fullName: user.fullName, email: user.email, position: 'Operator', role: 'employee', workplaceId: site.id,
      }).expect(201)).body
      // Activation is covered by the invitation suites; link the membership directly
      // so this suite does not consume the per-IP invitation acceptance budget.
      // Employment and the workplace assignment began last week, so shifts whose
      // work date is yesterday (including one spanning midnight) are covered.
      const lastWeek = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z')
      lastWeek.setUTCDate(lastWeek.getUTCDate() - 7)
      await run(async tx => {
        const membership = await tx.membership.create({ data: { organisationId: org.id, userId: user.id, role: 'EMPLOYEE' } })
        await tx.invitation.updateMany({ where: { employeeId: employee.id }, data: { revokedAt: new Date() } })
        await tx.employee.update({ where: { id: employee.id }, data: { status: 'active', membershipId: membership.id, employmentStartDate: lastWeek } })
        await tx.employeeWorkplace.updateMany({ where: { employeeId: employee.id }, data: { effectiveFrom: lastWeek } })
      })
      people.push({ user, employee, hdr: await login(user.email, password) })
    }
    const shift = (employeeId: string, startOffsetMs: number, endOffsetMs: number, workDate?: Date) => run(async tx => {
      const start = new Date(Date.now() + startOffsetMs)
      const [{ day }] = await tx.$queryRaw<{ day: Date }[]>`SELECT (${start}::timestamptz AT TIME ZONE 'Africa/Blantyre')::date AS day`
      return tx.plannedShift.create({ data: {
        organisationId: org.id, employeeId, workplaceId: site.id, workDate: workDate ?? day,
        scheduledStartAt: start, scheduledEndAt: new Date(Date.now() + endOffsetMs), graceMinutes: 10, plannedBreakMinutes: 0,
        scheduleVersion: 1, timezone: 'Africa/Blantyre', status: 'PLANNED',
      } })
    })
    /** Yesterday 08:00-17:00 Africa/Blantyre, entirely in the past. */
    const yesterdayShift = (employeeId: string) => run(async tx => {
      const [{ day, start, end }] = await tx.$queryRaw<{ day: Date; start: Date; end: Date }[]>`
        SELECT d AS day, (d + time '08:00') AT TIME ZONE 'Africa/Blantyre' AS start, (d + time '17:00') AT TIME ZONE 'Africa/Blantyre' AS end
        FROM (SELECT (clock_timestamp() AT TIME ZONE 'Africa/Blantyre')::date - 1 AS d) v`
      const created = await tx.plannedShift.create({ data: {
        organisationId: org.id, employeeId, workplaceId: site.id, workDate: day, scheduledStartAt: start, scheduledEndAt: end,
        graceMinutes: 10, plannedBreakMinutes: 0, scheduleVersion: 1, timezone: 'Africa/Blantyre', status: 'PLANNED',
      } })
      return { ...created, date: day.toISOString().slice(0, 10) }
    })
    return { owner, org, run, ownerHdr, root, site, people, shift, yesterdayShift, password }
  }

  it('replays identical attendance attempts, rejects changed payloads and never creates duplicate sessions', async () => {
    const server = app.getHttpServer()
    const f = await fixture('Attempts', 2)
    const [alice, bob] = f.people
    await f.shift(alice.employee.id, -30 * 60_000, 3 * 3600_000)
    const body = {
      clientRequestId: randomUUID(), action: 'CHECK_IN',
      credential: { method: 'QR', token: f.site.credentials.qrToken },
      location: { latitude: f.site.latitude, longitude: f.site.longitude, accuracyMetres: 5, capturedAt: new Date().toISOString() },
    }
    const submit = (hdr: Record<string, string>, b: object) => request(server).post(`${f.root}/attendance/attempts`).set(hdr).send(b)

    // Concurrent identical submissions (double tap, retried request) produce one session.
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => submit(alice.hdr, body).expect(201)))
    expect(concurrent[0].body).toMatchObject({ success: true, data: { action: 'CHECK_IN' } })
    expectStrictOpenApiResponse('AttendanceController_submit', 201, concurrent[0].body)
    for (const res of concurrent) expect(res.body).toEqual(concurrent[0].body)
    const sessions = () => f.run(tx => tx.attendanceSession.count({ where: { organisationId: f.org.id, employeeId: alice.employee.id } }))
    const attempts = () => f.run(tx => tx.attendanceAttempt.count({ where: { organisationId: f.org.id, employeeId: alice.employee.id } }))
    expect(await sessions()).toBe(1)
    expect(await attempts()).toBe(1)

    // A response lost after commit: the receipt lookup and a retry of the same
    // body return the original receipt.
    const receipt = await request(server).get(`${f.root}/attendance/attempts/by-request/${body.clientRequestId}`).set(alice.hdr).expect(200)
    expect(receipt.body).toEqual(concurrent[0].body)
    expect((await submit(alice.hdr, body).expect(201)).body).toEqual(concurrent[0].body)

    // Reusing the request ID for a different logical attempt is rejected.
    const changed = await submit(alice.hdr, { ...body, location: { ...body.location, accuracyMetres: 9 } }).expect(409)
    expect(changed.body.error.code).toBe('ATTENDANCE_REQUEST_CONFLICT')
    const switched = await submit(alice.hdr, { ...body, action: 'CHECK_OUT' }).expect(409)
    expect(switched.body.error.code).toBe('ATTENDANCE_REQUEST_CONFLICT')
    expect(await attempts()).toBe(1)

    // A new request ID cannot open a second session.
    const again = await submit(alice.hdr, { ...body, clientRequestId: randomUUID() }).expect(201)
    expect(again.body).toMatchObject({ success: false, error: { code: 'duplicate_check_in' } })
    expect(await sessions()).toBe(1)

    // An old (offline) capture is never accepted as attendance: it is persisted
    // for review, and its retry replays that receipt instead of re-evaluating.
    const old = { ...body, clientRequestId: randomUUID(), action: 'CHECK_OUT', location: { ...body.location, capturedAt: new Date(Date.now() - 600_000).toISOString() } }
    const staleReceipt = await submit(alice.hdr, old).expect(201)
    expect(staleReceipt.body).toMatchObject({ success: false, verificationStatus: 'REVIEW_REQUIRED', error: { code: 'stale_location' } })
    expect((await submit(alice.hdr, old).expect(201)).body).toEqual(staleReceipt.body)
    expect((await f.run(tx => tx.attendanceSession.findFirstOrThrow({ where: { employeeId: alice.employee.id } }))).sessionStatus).toBe('OPEN')

    // Request IDs are scoped to the employee: another employee cannot read or replay Alice's receipt.
    await request(server).get(`${f.root}/attendance/attempts/by-request/${body.clientRequestId}`).set(bob.hdr).expect(404)
    const bobResult = await submit(bob.hdr, body).expect(201)
    expect(bobResult.body.success).toBe(false)
    expect(bobResult.body.attemptId).not.toBe(concurrent[0].body.data.attemptId)
    expect(await f.run(tx => tx.attendanceSession.count({ where: { organisationId: f.org.id, employeeId: bob.employee.id } }))).toBe(0)

    // Concurrent check-outs with different request IDs complete the session exactly once.
    const out = (id: string) => submit(alice.hdr, { ...body, clientRequestId: id, action: 'CHECK_OUT',
      location: { ...body.location, capturedAt: new Date().toISOString() } }).expect(201)
    const outs = await Promise.all([out(randomUUID()), out(randomUUID())])
    expect(outs.map(r => r.body.success).sort()).toEqual([false, true])
    const completed = await f.run(tx => tx.attendanceSession.findFirstOrThrow({ where: { employeeId: alice.employee.id } }))
    expect(completed.sessionStatus).toBe('COMPLETED')
    expect(+completed.checkOutAt!).toBeGreaterThanOrEqual(+completed.checkInAt!)
  }, 90_000)

  it('limits workplace PIN guessing per employee and never echoes the PIN', async () => {
    const server = app.getHttpServer()
    const f = await fixture('Pin')
    const [worker] = f.people
    await f.shift(worker.employee.id, -30 * 60_000, 3 * 3600_000)
    const pin: string = f.site.credentials.pin
    const wrong = pin === '00000' ? '00001' : '00000'
    const attempt = (p: string) => request(server).post(`${f.root}/attendance/attempts`).set(worker.hdr).send({
      clientRequestId: randomUUID(), action: 'CHECK_IN', credential: { method: 'PIN', workplaceId: f.site.id, pin: p },
      location: { latitude: f.site.latitude, longitude: f.site.longitude, accuracyMetres: 5, capturedAt: new Date().toISOString() },
    }).expect(201)
    for (let i = 0; i < 8; i++) {
      const res = await attempt(wrong)
      expect(res.body).toMatchObject({ success: false, error: { code: 'invalid_pin' } })
      expect(JSON.stringify(res.body)).not.toContain(wrong)
    }
    // After eight failures in the window even the correct PIN is refused.
    const limited = await attempt(pin)
    expect(limited.body).toMatchObject({ success: false, error: { code: 'rate_limited' } })
    expect(JSON.stringify(limited.body)).not.toContain(pin)
    expect(await f.run(tx => tx.attendanceSession.count({ where: { employeeId: worker.employee.id } }))).toBe(0)
  }, 90_000)

  it('accepts offline captures only as pending correction requests, idempotently and without attendance records', async () => {
    const server = app.getHttpServer()
    const f = await fixture('Drafts')
    const [worker] = f.people
    const shift = await f.yesterdayShift(worker.employee.id)
    const draft = {
      clientRequestId: randomUUID(), date: shift.date, type: 'connection_failed',
      reason: 'Recorded offline: no connectivity at the workplace.', proposedCheckIn: '08:04', proposedCheckOut: '16:58',
    }
    const sync = (b: object, hdr: Record<string, string> = worker.hdr, extra: Record<string, string> = {}) =>
      request(server).post(`${f.root}/corrections`).set(hdr).set(extra).send(b)

    // Concurrent duplicate deliveries of one queued draft produce one correction.
    const results = await Promise.all(Array.from({ length: 3 }, () => sync(draft).expect(201)))
    expectStrictOpenApiResponse('CorrectionsController_create', 201, results[0].body)
    expect(results[0].body).toMatchObject({ status: 'pending', type: 'connection_failed', clientRequestId: draft.clientRequestId, proposedCheckIn: '08:04', proposedCheckOut: '16:58' })
    for (const r of results) expect(r.body.id).toBe(results[0].body.id)
    const corrections = () => f.run(tx => tx.attendanceCorrection.count({ where: { organisationId: f.org.id, employeeId: worker.employee.id } }))
    expect(await corrections()).toBe(1)
    // A submitted draft is not attendance.
    expect(await f.run(tx => tx.attendanceSession.count({ where: { employeeId: worker.employee.id } }))).toBe(0)

    // Lost response: the retry returns the same correction and its real review status.
    expect((await sync(draft).expect(201)).body.id).toBe(results[0].body.id)
    // The same key through the Idempotency-Key header is equivalent.
    const { clientRequestId, ...withoutKey } = draft
    expect((await sync(withoutKey, worker.hdr, { 'Idempotency-Key': clientRequestId }).expect(201)).body.id).toBe(results[0].body.id)

    // Permanent rejections.
    expect((await sync({ ...draft, proposedCheckOut: '17:30' }).expect(409)).body.error.code).toBe('CORRECTION_REQUEST_CONFLICT')
    expect((await sync({ ...draft, clientRequestId: randomUUID() }).expect(409)).body.error.code).toBe('CORRECTION_ALREADY_PENDING')
    expect((await sync({ ...draft, clientRequestId: randomUUID(), date: '2020-01-01' }).expect(404)).body.error.code).toBe('NO_SHIFT_FOR_CORRECTION')
    expect((await sync({ ...draft, clientRequestId: randomUUID(), proposedCheckIn: '17:30', proposedCheckOut: '17:00' }).expect(400)).body.error.code).toBe('INVALID_INPUT')
    await sync({ ...draft, clientRequestId: 'not-a-uuid' }).expect(400)
    expect(await corrections()).toBe(1)

    // Review is required; approval (not submission) creates the attendance record.
    const reviewed = await request(server).post(`${f.root}/corrections/${results[0].body.id}/review`).set(f.ownerHdr).send({ decision: 'approved' }).expect(201)
    expect(reviewed.body.status).toBe('approved')
    const session = await f.run(tx => tx.attendanceSession.findFirstOrThrow({ where: { employeeId: worker.employee.id } }))
    expect(session).toMatchObject({ checkInMethod: 'CORRECTION', checkOutMethod: 'CORRECTION', sessionStatus: 'COMPLETED', plannedShiftId: shift.id })
    // A late retry of the processed draft returns the reviewed state and changes nothing.
    const late = await sync(draft).expect(201)
    expect(late.body).toMatchObject({ id: results[0].body.id, status: 'approved' })
    expect(await corrections()).toBe(1)
    expect(await f.run(tx => tx.attendanceSession.count({ where: { employeeId: worker.employee.id } }))).toBe(1)
    expect(await f.run(tx => tx.auditLog.count({ where: { organisationId: f.org.id, action: { in: ['correction.submitted', 'correction.approved'] } } }))).toBe(2)
  }, 90_000)

  it('rejects drafts from expired sessions, other tenants, other employees and employees who are no longer active', async () => {
    const server = app.getHttpServer()
    const f = await fixture('Scope', 2)
    const other = await fixture('Other')
    const [worker, colleague] = f.people
    const shift = await f.yesterdayShift(worker.employee.id)
    const draft = { clientRequestId: randomUUID(), date: shift.date, type: 'connection_failed', reason: 'Recorded offline at the depot.', proposedCheckIn: '08:10' }
    const count = () => f.run(tx => tx.attendanceCorrection.count({ where: { organisationId: f.org.id } }))

    await request(server).post(`${f.root}/corrections`).set(headers).send(draft).expect(401)
    // Another organisation: the worker is not a member.
    expect((await request(server).post(`${other.root}/corrections`).set(worker.hdr).send(draft).expect(403)).body.error.code).toBe('FORBIDDEN')
    // A colleague has no shift on that date; the draft cannot attach to the worker's shift.
    expect((await request(server).post(`${f.root}/corrections`).set(colleague.hdr).send(draft).expect(404)).body.error.code).toBe('NO_SHIFT_FOR_CORRECTION')
    // Owners without an employee profile cannot submit employee drafts.
    await request(server).post(`${f.root}/corrections`).set(f.ownerHdr).send(draft).expect(403)
    expect(await count()).toBe(0)

    // Eligibility changes while offline: a deactivated employee's queued draft is permanently refused.
    await request(server).patch(`${f.root}/employees/${worker.employee.id}/status`).set(f.ownerHdr).send({ active: false }).expect(200)
    await request(server).post(`${f.root}/corrections`).set(worker.hdr).send(draft).expect(403)
    expect(await count()).toBe(0)
    void other
  }, 90_000)
})
