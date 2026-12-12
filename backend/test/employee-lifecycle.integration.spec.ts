import { randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import request from 'supertest'
import { createApp } from '../src/http'
import { ApiError } from '../src/common/api-error'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { employeeUniqueViolation } from '../src/modules/workforce/employees.service'
import { expectStrictOpenApiResponse } from './openapi-response.helper'

// Phase 43 employee creation and lifecycle regressions. Each scenario asserts the
// committed database state as well as the API response.
describe('employee creation reliability and lifecycle', () => {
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
  const employeeLimitSetting = process.env.EMPLOYEE_LIMIT_ENFORCED
  afterEach(() => {
    if (employeeLimitSetting === undefined) delete process.env.EMPLOYEE_LIMIT_ENFORCED
    else process.env.EMPLOYEE_LIMIT_ENFORCED = employeeLimitSetting
  })

  async function owner(label: string, password = randomUUID()) {
    const user = await db.user.create({ data: { email: `${randomUUID()}@lifecycle.test`, fullName: `${label} Owner`, passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const org = await tenants.create(user.id, `${label} Org`)
    const login = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({ email: user.email, password }).expect(200)
    const hdr = { ...headers, Cookie: login.headers['set-cookie'][0].split(';')[0] }
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(user.id, org.id, work)
    const root = `/api/v1/organisations/${org.id}`
    return { user, org, hdr, run, root, password }
  }
  const input = (o: object = {}) => ({ fullName: 'Lifecycle Employee', email: `${randomUUID()}@lifecycle.test`, position: 'Staff', role: 'employee', ...o })
  const counts = (run: Awaited<ReturnType<typeof owner>>['run'], orgId: string) => run(async tx => ({
    employees: await tx.employee.count({ where: { organisationId: orgId } }),
    invitations: await tx.invitation.count({ where: { organisationId: orgId } }),
    mail: await tx.authMail.count({ where: { organisationId: orgId } }),
    assignments: await tx.employeeWorkplace.count({ where: { organisationId: orgId } }),
    schedules: await tx.scheduleAssignment.count({ where: { organisationId: orgId } }),
    audit: await tx.auditLog.count({ where: { organisationId: orgId, action: 'employee.invited' } }),
  }))

  it('creates an employee with assignments, invitation and audit in one committed transaction', async () => {
    const server = app.getHttpServer()
    const a = await owner('Create')
    const site = (await request(server).post(`${a.root}/workplaces`).set(a.hdr).send({
      name: 'Main Site', address: '1 Road', latitude: -15.78, longitude: 35.0, locationSource: 'MANUAL_MAP',
    }).expect(201)).body
    const schedule = (await request(server).post(`${a.root}/schedules`).set(a.hdr).send({
      name: 'Day', days: [1, 2, 3, 4, 5], startTime: '08:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 30,
    }).expect(201)).body
    const email = `  Mixed.Case-${randomUUID()}@Lifecycle.TEST `
    const created = await request(server).post(`${a.root}/employees`).set(a.hdr)
      .send(input({ email, workplaceId: site.id, scheduleId: schedule.id, clientRequestId: randomUUID() })).expect(201)
    expectStrictOpenApiResponse('EmployeeController_create', 201, created.body)
    expect(created.body).toMatchObject({ email: email.trim().toLowerCase(), employeeCode: 'EMP-0001', status: 'invited', workplaceId: site.id, scheduleId: schedule.id })
    expect(await counts(a.run, a.org.id)).toEqual({ employees: 1, invitations: 1, mail: 1, assignments: 1, schedules: 1, audit: 1 })
    // Email duplicate detection uses the normalised address.
    const dup = await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ email: email.toUpperCase() })).expect(409)
    expect(dup.body.error.code).toBe('EMPLOYEE_EMAIL_EXISTS')
    expect(dup.body.requestId).toEqual(expect.any(String))
    expect(JSON.stringify(dup.body)).not.toMatch(/P2002|constraint|employees_|prisma/i)
  }, 60_000)

  it('rejects failed creations without partial writes or consuming an employee number', async () => {
    const server = app.getHttpServer()
    const a = await owner('Rollback')
    const b = await owner('Foreign')
    const foreignSite = (await request(server).post(`${b.root}/workplaces`).set(b.hdr).send({
      name: 'Foreign Site', address: '2 Road', latitude: -13.9, longitude: 33.7, locationSource: 'MANUAL_MAP',
    }).expect(201)).body
    const foreignSchedule = (await request(server).post(`${b.root}/schedules`).set(b.hdr).send({
      name: 'Foreign', days: [1], startTime: '08:00', endTime: '17:00', graceMinutes: 0, breakMinutes: 0,
    }).expect(201)).body
    const first = (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input()).expect(201)).body
    const before = await counts(a.run, a.org.id)

    const failures: [object, string][] = [
      [input({ workplaceId: foreignSite.id }), 'WORKPLACE_UNAVAILABLE'],
      [input({ scheduleId: foreignSchedule.id }), 'SCHEDULE_UNAVAILABLE'],
      [input({ email: first.email }), 'EMPLOYEE_EMAIL_EXISTS'],
      [input({ employeeCode: first.employeeCode }), 'EMPLOYEE_ID_CONFLICT'],
    ]
    for (const [body, code] of failures) {
      const res = await request(server).post(`${a.root}/employees`).set(a.hdr).send(body).expect(409)
      expect(res.body.error.code).toBe(code)
    }
    await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ fullName: 'x' })).expect(400)
    expect(await counts(a.run, a.org.id)).toEqual(before)
    // The foreign organisation's workplace and schedule were not assigned or modified.
    expect(await b.run(tx => tx.employeeWorkplace.count({ where: { workplaceId: foreignSite.id } }))).toBe(0)

    const next = await request(server).post(`${a.root}/employees`).set(a.hdr).send(input()).expect(201)
    expect(next.body.employeeCode).toBe('EMP-0002')
  }, 60_000)

  it('enforces the plan allowance under concurrency, counting invited and active but not deactivated or removed employees', async () => {
    process.env.EMPLOYEE_LIMIT_ENFORCED = 'true' // Commercial enforcement; the pilot default suspends the limit.
    const server = app.getHttpServer()
    const a = await owner('Quota') // Micro trial: three employees
    const create = (o: object = {}) => request(server).post(`${a.root}/employees`).set(a.hdr).send(input(o))
    const e1 = (await create().expect(201)).body
    const e2 = (await create().expect(201)).body

    const racing = await Promise.all([create(), create(), create()])
    expect(racing.map(r => r.status).sort()).toEqual([201, 409, 409])
    expect(racing.filter(r => r.status === 409).every(r => r.body.error.code === 'EMPLOYEE_LIMIT_REACHED')).toBe(true)
    const live = () => a.run(tx => tx.employee.count({ where: { organisationId: a.org.id, status: { notIn: ['deactivated', 'removed'] } } }))
    expect(await live()).toBe(3)

    // Deactivation releases a slot; reactivation at the limit is refused.
    await request(server).patch(`${a.root}/employees/${e1.id}/status`).set(a.hdr).send({ active: false }).expect(200)
    const replacement = (await create().expect(201)).body
    const reactivate = await request(server).patch(`${a.root}/employees/${e1.id}/status`).set(a.hdr).send({ active: true }).expect(409)
    expect(reactivate.body.error.code).toBe('EMPLOYEE_LIMIT_REACHED')
    expect(await a.run(tx => tx.employee.findUniqueOrThrow({ where: { id: e1.id } }))).toMatchObject({ status: 'deactivated' })

    // Permanent removal releases a slot and the reactivation then succeeds.
    await request(server).delete(`${a.root}/employees/${replacement.id}`).set(a.hdr).expect(204)
    expect((await request(server).patch(`${a.root}/employees/${e1.id}/status`).set(a.hdr).send({ active: true }).expect(200)).body.status).toBe('invited')
    expect(await live()).toBe(3)
    void e2
  }, 60_000)

  it('suspends the plan employee limit for the free pilot and reapplies it when enforcement resumes', async () => {
    const server = app.getHttpServer()
    const a = await owner('Pilot') // Micro trial: three employees when enforced
    const create = () => request(server).post(`${a.root}/employees`).set(a.hdr).send(input())
    const status = (id: string, active: boolean) => request(server).patch(`${a.root}/employees/${id}/status`).set(a.hdr).send({ active })
    const live = () => a.run(tx => tx.employee.count({ where: { organisationId: a.org.id, status: { notIn: ['deactivated', 'removed'] } } }))
    const subscription = async () => {
      const res = await request(server).get(`${a.root}/subscription`).set(a.hdr).expect(200)
      expectStrictOpenApiResponse('WorkspaceOperations_subscription', 200, res.body)
      return res.body
    }

    // Pilot default (setting unset): creation and reactivation ignore the plan limit.
    delete process.env.EMPLOYEE_LIMIT_ENFORCED
    const first = (await create().expect(201)).body
    for (let i = 0; i < 3; i++) await create().expect(201)
    process.env.EMPLOYEE_LIMIT_ENFORCED = 'false'
    // Concurrent creations past the former limit all commit, with distinct identifiers.
    const racing = await Promise.all([create(), create(), create()])
    expect(racing.map(r => r.status)).toEqual([201, 201, 201])
    expect(new Set(racing.map(r => r.body.employeeCode)).size).toBe(3)
    expect(await live()).toBe(7)
    await status(first.id, false).expect(200)
    expect((await status(first.id, true).expect(200)).body.status).toBe('invited')
    expect(await subscription()).toMatchObject({ planId: 'micro', activeEmployees: 7, employeeLimitEnforced: false })

    // Resumed enforcement keeps existing employees but refuses growth past the plan limit.
    process.env.EMPLOYEE_LIMIT_ENFORCED = 'true'
    expect((await create().expect(409)).body.error.code).toBe('EMPLOYEE_LIMIT_REACHED')
    await status(first.id, false).expect(200)
    expect((await status(first.id, true).expect(409)).body.error.code).toBe('EMPLOYEE_LIMIT_REACHED')
    expect(await live()).toBe(6)
    expect(await subscription()).toMatchObject({ activeEmployees: 6, employeeLimitEnforced: true })
  }, 60_000)

  it('keeps identifiers stable and reserved, locks accepted emails and classifies invitation lifecycle conflicts', async () => {
    const server = app.getHttpServer()
    const a = await owner('Lifecycle')
    const password = randomUUID()
    const created = (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ employeeCode: 'LEGACY-7' })).expect(201)).body
    expect(created.employeeCode).toBe('LEGACY-7')
    const generated = (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input()).expect(201)).body
    expect(generated.employeeCode).toBe('EMP-0001')

    // Resend replaces the pending invitation.
    await request(server).post(`${a.root}/employees/${created.id}/invitation`).set(a.hdr).expect(204)
    const invites = await a.run(tx => tx.invitation.findMany({ where: { employeeId: created.id }, orderBy: { createdAt: 'asc' } }))
    expect(invites).toHaveLength(2)
    expect(invites[0].revokedAt).not.toBeNull()
    expect(invites[1].revokedAt).toBeNull()

    // Shared activation links preserve an emailed invitation that is still pending.
    await request(server).post(`${a.root}/employees/${generated.id}/activation-link`).set(a.hdr).expect(201)
    expect(await a.run(tx => tx.invitation.count({ where: { employeeId: generated.id, revokedAt: null } }))).toBe(2)

    // An existing global identity accepts through a shared link; the email is then locked.
    const existing = await db.user.create({ data: { email: `${randomUUID()}@lifecycle.test`, fullName: 'Existing Person', passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const linked = (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ email: existing.email, fullName: existing.fullName })).expect(201)).body
    const share = (await request(server).post(`${a.root}/employees/${linked.id}/activation-link`).set(a.hdr).expect(201)).body.activationLink
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(share).searchParams.get('token'), password }).expect(204)
    const active = (await request(server).get(`${a.root}/employees/${linked.id}`).set(a.hdr).expect(200)).body
    expect(active).toMatchObject({ status: 'active', employeeCode: 'EMP-0002' })

    const relabel = await request(server).put(`${a.root}/employees/${linked.id}`).set(a.hdr)
      .send(input({ email: `${randomUUID()}@lifecycle.test`, fullName: existing.fullName })).expect(409)
    expect(relabel.body.error.code).toBe('EMPLOYEE_EMAIL_LOCKED')
    const resendActive = await request(server).post(`${a.root}/employees/${linked.id}/invitation`).set(a.hdr).expect(409)
    expect(resendActive.body.error.code).toBe('EMPLOYEE_NOT_INVITABLE')
    // Editing never changes the identifier, even when the client sends another one.
    const edited = await request(server).put(`${a.root}/employees/${linked.id}`).set(a.hdr)
      .send(input({ email: existing.email, fullName: 'Renamed Person', employeeCode: 'EMP-9999' })).expect(200)
    expect(edited.body).toMatchObject({ fullName: 'Renamed Person', employeeCode: 'EMP-0002' })

    // Deactivated employees cannot be re-invited.
    await request(server).patch(`${a.root}/employees/${created.id}/status`).set(a.hdr).send({ active: false }).expect(200)
    expect((await request(server).post(`${a.root}/employees/${created.id}/invitation`).set(a.hdr).expect(409)).body.error.code).toBe('EMPLOYEE_NOT_INVITABLE')
    expect(await a.run(tx => tx.invitation.count({ where: { employeeId: created.id, revokedAt: null, acceptedAt: null } }))).toBe(0)

    // Removed identifiers are never reissued, including client-supplied legacy identifiers.
    await request(server).delete(`${a.root}/employees/${created.id}`).set(a.hdr).expect(204)
    expect((await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ employeeCode: 'LEGACY-7' })).expect(409)).body.error.code).toBe('EMPLOYEE_ID_CONFLICT')
  }, 60_000)

  it('protects a global identity shared with another organisation when one organisation removes its employee', async () => {
    const server = app.getHttpServer()
    const a = await owner('Employer')
    const b = await owner('Second')
    // The owner of organisation B is invited as an employee of organisation A.
    const employee = (await request(server).post(`${a.root}/employees`).set(a.hdr)
      .send(input({ email: b.user.email, fullName: b.user.fullName })).expect(201)).body
    const share = (await request(server).post(`${a.root}/employees/${employee.id}/activation-link`).set(a.hdr).expect(201)).body.activationLink
    // A shared link cannot take over an existing identity without its password.
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(share).searchParams.get('token'), password: randomUUID() }).expect(400)
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(share).searchParams.get('token'), password: b.password }).expect(204)
    expect(await db.user.count({ where: { email: b.user.email } })).toBe(1)

    await request(server).delete(`${a.root}/employees/${employee.id}`).set(a.hdr).expect(204)
    const removed = await a.run(tx => tx.employee.findUniqueOrThrow({ where: { id: employee.id } }))
    expect(removed).toMatchObject({ status: 'removed', email: null, membershipId: null, employeeCode: 'EMP-0001' })
    const user = await db.user.findUniqueOrThrow({ where: { id: b.user.id } })
    expect(user.status).toBe('ACTIVE')
    // Still the owner of organisation B, and still able to sign in and use it.
    const login = await request(server).post('/api/v1/auth/login').set(headers).send({ email: b.user.email, password: b.password }).expect(200)
    const cookie = { ...headers, Cookie: login.headers['set-cookie'][0].split(';')[0] }
    await request(server).get(`${b.root}/employees`).set(cookie).expect(200)
    await request(server).get(`${a.root}/employees`).set(cookie).expect(403)
  }, 60_000)

  it('restricts employee administration to owners', async () => {
    const server = app.getHttpServer()
    const a = await owner('Roles')
    const password = randomUUID()
    const worker = await db.user.create({ data: { email: `${randomUUID()}@lifecycle.test`, fullName: 'Supervisor', passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() } })
    const sup = (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input({ email: worker.email, role: 'supervisor' })).expect(201)).body
    const share = (await request(server).post(`${a.root}/employees/${sup.id}/activation-link`).set(a.hdr).expect(201)).body.activationLink
    await request(server).post('/api/v1/auth/accept-invitation').set(headers).send({ token: new URL(share).searchParams.get('token'), password }).expect(204)
    const login = await request(server).post('/api/v1/auth/login').set(headers).send({ email: worker.email, password }).expect(200)
    const supHdr = { ...headers, Cookie: login.headers['set-cookie'][0].split(';')[0] }
    const before = await counts(a.run, a.org.id)
    await request(server).post(`${a.root}/employees`).set(supHdr).send(input()).expect(403)
    await request(server).put(`${a.root}/employees/${sup.id}`).set(supHdr).send(input({ email: worker.email, role: 'supervisor' })).expect(403)
    await request(server).delete(`${a.root}/employees/${sup.id}`).set(supHdr).expect(403)
    await request(server).post(`${a.root}/employees/${sup.id}/invitation`).set(supHdr).expect(403)
    expect(await counts(a.run, a.org.id)).toEqual(before)
  }, 60_000)

  it('classifies unique-index races instead of returning a bare conflict', async () => {
    const server = app.getHttpServer()
    const a = await owner('Race')
    const [x, y] = await Promise.all([1, 2].map(async () => (await request(server).post(`${a.root}/employees`).set(a.hdr).send(input()).expect(201)).body))
    // Concurrent edits of two employees to the same new address: both pass the
    // explicit duplicate check before either commits, so one reaches the index.
    for (let round = 0; round < 5; round++) {
      const email = `${randomUUID()}@lifecycle.test`
      const results = await Promise.all([x, y].map(e => request(server).put(`${a.root}/employees/${e.id}`).set(a.hdr)
        .send(input({ email, fullName: e.fullName }))))
      expect(results.map(r => r.status).sort()).toEqual([200, 409])
      expect(results.find(r => r.status === 409)!.body.error.code).toBe('EMPLOYEE_EMAIL_EXISTS')
      expect(await a.run(tx => tx.employee.count({ where: { organisationId: a.org.id, email } }))).toBe(1)
    }
    // PostgreSQL's violation, as Prisma reports it (no index name), maps to the caller's classification.
    const raw = (data: Partial<Prisma.EmployeeUncheckedCreateInput>) => a.run(tx => tx.employee.create({ data: {
      organisationId: a.org.id, fullName: 'Race', email: `${randomUUID()}@lifecycle.test`, position: 'Staff', employeeCode: `RACE-${randomUUID()}`, ...data,
    } })).then(() => undefined, (error: unknown) => error)
    const violation = await raw({ employeeCode: x.employeeCode })
    expect(violation).toBeInstanceOf(Prisma.PrismaClientKnownRequestError)
    expect((employeeUniqueViolation(violation, 'CONCURRENT_UPDATE') as ApiError).code).toBe('CONCURRENT_UPDATE')
    const unrelated = new Error('unrelated')
    expect(employeeUniqueViolation(unrelated, 'CONCURRENT_UPDATE')).toBe(unrelated)
  }, 60_000)
})
