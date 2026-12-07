import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { Employees } from '../src/modules/workforce/employees.service'
import { INVITATION_VALIDITY_HOURS } from '../src/modules/workforce/invitations.service'
import { hashPassword } from '../src/modules/auth/auth.service'

let app: Awaited<ReturnType<typeof createApp>>

beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
  app = await createApp()
  await app.init()
})
afterAll(async () => { await app?.close() })

it('uses a database-clock 48-hour invitation that preview does not consume and resend replaces explicitly', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees)
  const password = randomUUID(), hash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const worker = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Invitee', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Phase 40 invitations')
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const employee = await run((tx, c) => employees.save(tx, c, { email: worker.email, fullName: worker.fullName,
    employeeCode: randomUUID(), position: 'Staff', role: 'employee' }))
  const shared = await run((tx, c) => employees.invite(tx, c, employee.id, true))
  const link = new URL(shared!.activationLink)
  const token = link.searchParams.get('token')!
  const record = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id, revokedAt: null } }))
  expect(INVITATION_VALIDITY_HOURS).toBe(48)
  expect(+record.expiresAt - +record.createdAt).toBeGreaterThan(48 * 3600_000 - 5000)
  expect(+record.expiresAt - +record.createdAt).toBeLessThan(48 * 3600_000 + 5000)

  // Opening the link repeatedly is safe: no consumption and no state change.
  for (let i = 0; i < 2; i++) {
    const preview = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(200)
    expect(preview.body).toMatchObject({ status: 'pending', validityHours: 48, organisationId: org.id, email: worker.email })
    expect(preview.body.expiresAt).toBe(record.expiresAt.toISOString())
  }
  expect(await run(tx => tx.invitation.findUniqueOrThrow({ where: { id: record.id } })).then(i => i.acceptedAt)).toBeNull()

  // Expiry is enforced against the database clock, not the node clock.
  await run(tx => tx.invitation.update({ where: { id: record.id }, data: { expiresAt: new Date(Date.now() - 1000) } }))
  const expired = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(400)
  expect(expired.body).toMatchObject({ success: false, error: { code: 'INVITATION_EXPIRED' } })

  // Resend issues exactly one replacement and revokes the previous token.
  await run((tx, c) => employees.invite(tx, c, employee.id, true))
  const old = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(409)
  expect(old.body.error.code).toBe('INVITATION_REVOKED')
  const replacement = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id, revokedAt: null } }))
  expect(replacement.id).not.toBe(record.id)

  // An ordinary profile edit must not silently invalidate a live invitation.
  const before = replacement.tokenHash
  await run((tx, c) => employees.save(tx, c, { email: worker.email, fullName: 'Invitee renamed',
    employeeCode: employee.employeeCode, position: 'Staff', role: 'employee' }, employee.id))
  const after = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id, revokedAt: null } }))
  expect(after.tokenHash).toBe(before)
}, 120_000)

it('reports invitation state to owners and guards it with tenant isolation and atomic activation', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees)
  const password = randomUUID(), hash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const intruder = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Other', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Phase 40 status'), other = await tenants.create(intruder.id, 'Phase 40 other')
  const workerEmail = `${randomUUID()}@p40.test`
  const worker = await db.user.create({ data: { email: workerEmail, fullName: 'Worker account', status: 'ACTIVE',
    passwordHash: hash, emailVerifiedAt: new Date() } })
  const login = async (email: string) => {
    const response = await request(app.getHttpServer()).post('/api/v1/auth/login')
      .set({ Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }).send({ email, password }).expect(200)
    return response.headers['set-cookie'][0].split(';')[0]
  }
  const ownerCookie = await login(owner.email), intruderCookie = await login(intruder.email)
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const employee = await run((tx, c) => employees.save(tx, c, { email: worker.email, fullName: 'Worker',
    employeeCode: randomUUID(), position: 'Staff', role: 'employee' }))
  const shared = await run((tx, c) => employees.invite(tx, c, employee.id, true))
  const token = new URL(shared!.activationLink).searchParams.get('token')!
  const path = `/api/v1/organisations/${org.id}/employees/${employee.id}/invitation`
  const status = await request(app.getHttpServer()).get(path).set('Cookie', ownerCookie).expect(200)
  expect(status.body).toMatchObject({ status: 'pending', validityHours: 48, resendPermitted: true,
    providerAccepted: false, confirmedDelivery: false })
  expect(status.body.deliveryStatus).toBe('not_sent')
  const crossTenant = await request(app.getHttpServer()).get(`/api/v1/organisations/${other.id}/employees/${employee.id}/invitation`)
    .set('Cookie', ownerCookie).expect(403)
  expect(crossTenant.body.success).toBe(false)
  const otherView = await request(app.getHttpServer()).get(`/api/v1/organisations/${other.id}/employees/${employee.id}/invitation`)
    .set('Cookie', intruderCookie).expect(200)
  expect(otherView.body.status).toBe('not_invited')

  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
  const attempts = await Promise.all([
    request(app.getHttpServer()).post('/api/v1/auth/accept-invitation').set(headers).send({ token, password }),
    request(app.getHttpServer()).post('/api/v1/auth/accept-invitation').set(headers).send({ token, password }),
  ])
  expect(attempts.map(a => a.status).sort()).toEqual([204, 409])
  const used = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(409)
  expect(used.body.error.code).toBe('INVITATION_ALREADY_USED')
  const accepted = await request(app.getHttpServer()).get(path).set('Cookie', ownerCookie).expect(200)
  expect(accepted.body).toMatchObject({ status: 'accepted', resendPermitted: false })
}, 120_000)
