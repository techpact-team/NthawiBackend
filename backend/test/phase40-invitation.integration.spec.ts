import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { Employees } from '../src/modules/workforce/employees.service'
import { INVITATION_VALIDITY_HOURS, Invitations } from '../src/modules/workforce/invitations.service'
import { hashPassword } from '../src/modules/auth/auth.service'
import { digest } from '../src/common/secrets'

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
  const record = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id, tokenHash: digest(token), revokedAt: null } }))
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

  // Explicit email resend revokes both the emailed and shared tokens.
  await run((tx, c) => employees.invite(tx, c, employee.id, false))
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
    confirmedDelivery: false })
  expect(['queued', 'sending', 'accepted']).toContain(status.body.deliveryStatus)
  expect(status.body.providerAccepted).toBe(status.body.deliveryStatus === 'accepted')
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
  expect(attempts.find(a => a.status === 409)?.body.error.code).toBe('INVITATION_ALREADY_USED')
  const outstanding = await run(tx => tx.invitation.count({ where: {
    employeeId: employee.id, acceptedAt: null, revokedAt: null,
  } }))
  expect(outstanding).toBe(0)
  const used = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(409)
  expect(used.body.error.code).toBe('INVITATION_ALREADY_USED')
  const accepted = await request(app.getHttpServer()).get(path).set('Cookie', ownerCookie).expect(200)
  expect(accepted.body).toMatchObject({ status: 'accepted', resendPermitted: false })
}, 120_000)

it('enforces the full invitation lifecycle across profile edits, identity changes, deactivation, reactivation, shared links and rollbacks', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees)
  const invitations = app.get(Invitations)
  const password = randomUUID(), hash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Phase 40 lifecycle')
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
  const login = async (email: string) => {
    const response = await request(app.getHttpServer()).post('/api/v1/auth/login').set(headers).send({ email, password }).expect(200)
    return response.headers['set-cookie'][0].split(';')[0]
  }
  const ownerCookie = await login(owner.email)
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const api = request(app.getHttpServer())
  const root = `/api/v1/organisations/${org.id}`

  // 1. Create employee -> emailed invite; multiple shareable links preserve emailed and prior shared links.
  const brandNewEmail = `${randomUUID()}@p40-new.test`
  const created = await api.post(`${root}/employees`).set({ ...headers, Cookie: ownerCookie }).send({
    email: brandNewEmail, fullName: 'New Hire', employeeCode: 'NH-1', position: 'Guard', role: 'employee',
  }).expect(201)
  const empId = created.body.id as string
  const emailInvite1 = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: empId, deliveryStatus: 'queued' } }))
  const mailJob1 = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id, invitationId: emailInvite1.id } })
  // Simulate provider acceptance on emailInvite1, then generate two shared links.
  await db.authMail.update({ where: { id: mailJob1.id }, data: { status: 'accepted', attempts: 1, sentAt: new Date(), acceptedAt: new Date(), providerMessageId: '<msg1@nthawi.tech>' } })
  const share1 = (await api.post(`${root}/employees/${empId}/activation-link`).set({ ...headers, Cookie: ownerCookie }).expect(201)).body.activationLink as string
  const share2 = (await api.post(`${root}/employees/${empId}/activation-link`).set({ ...headers, Cookie: ownerCookie }).expect(201)).body.activationLink as string
  const tokenS1 = new URL(share1).searchParams.get('token')!
  const tokenS2 = new URL(share2).searchParams.get('token')!

  // Shared links must not conceal the emailed invitation delivery status.
  const statusAfterShare = await api.get(`${root}/employees/${empId}/invitation`).set('Cookie', ownerCookie).expect(200)
  expect(statusAfterShare.body).toMatchObject({
    status: 'pending',
    validityHours: 48,
    deliveryStatus: 'accepted',
    attempts: 1,
    providerAccepted: true,
    confirmedDelivery: false,
    failureReason: null,
    resendPermitted: true,
  })
  expect(statusAfterShare.body.lastSendingAttemptAt).toBeTruthy()
  // Both shareable tokens remain valid concurrently.
  await api.post('/api/v1/auth/invitation').set(headers).send({ token: tokenS1 }).expect(200)
  await api.post('/api/v1/auth/invitation').set(headers).send({ token: tokenS2 }).expect(200)

  // 2. Shared links cannot establish ownership of a brand-new or unverified (PENDING) global email identity, and failures roll back cleanly.
  const sharedNewFail = await api.post('/api/v1/auth/accept-invitation').set(headers).send({ token: tokenS1, password }).expect(400)
  expect(sharedNewFail.body.error.code).toBe('INVITATION_INVALID')
  expect(await db.user.findUnique({ where: { email: brandNewEmail } })).toBeNull()
  expect(await run(tx => tx.invitation.findUniqueOrThrow({ where: { id: emailInvite1.id } })).then(i => i.acceptedAt)).toBeNull()
  expect(await run(tx => tx.employee.findUniqueOrThrow({ where: { id: empId } }))).toMatchObject({ status: 'invited', membershipId: null })

  const pendingEmail = `${randomUUID()}@p40-pending.test`
  await db.user.create({ data: { email: pendingEmail, fullName: 'Unverified', status: 'PENDING', passwordHash: hash } })
  const pendingEmp = await run((tx, c) => employees.save(tx, c, { email: pendingEmail, fullName: 'Unverified', employeeCode: 'NH-P', position: 'Staff', role: 'employee' }))
  const pendingShare = await run((tx, c) => employees.invite(tx, c, pendingEmp.id, true))
  const pendingShareToken = new URL(pendingShare!.activationLink).searchParams.get('token')!
  const sharedPendingFail = await api.post('/api/v1/auth/accept-invitation').set(headers).send({ token: pendingShareToken, password }).expect(400)
  expect(sharedPendingFail.body.error.code).toBe('INVITATION_INVALID')
  expect((await db.user.findUniqueOrThrow({ where: { email: pendingEmail } })).status).toBe('PENDING')

  // 3. Role change and email change revoke previous outstanding invitations and issue a replacement.
  await api.put(`${root}/employees/${empId}`).set({ ...headers, Cookie: ownerCookie }).send({
    email: brandNewEmail, fullName: 'New Hire', employeeCode: 'NH-1', position: 'Lead', role: 'supervisor',
  }).expect(200)
  expect((await api.post('/api/v1/auth/invitation').set(headers).send({ token: tokenS1 }).expect(409)).body.error.code).toBe('INVITATION_REVOKED')
  expect((await api.post('/api/v1/auth/invitation').set(headers).send({ token: tokenS2 }).expect(409)).body.error.code).toBe('INVITATION_REVOKED')
  const roleInvite = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: empId, revokedAt: null } }))
  expect(roleInvite.role).toBe('supervisor')

  const changedEmail = `${randomUUID()}@p40-changed.test`
  await api.put(`${root}/employees/${empId}`).set({ ...headers, Cookie: ownerCookie }).send({
    email: changedEmail, fullName: 'New Hire', employeeCode: 'NH-1', position: 'Lead', role: 'supervisor',
  }).expect(200)
  expect(await run(tx => tx.invitation.findUniqueOrThrow({ where: { id: roleInvite.id } })).then(i => i.revokedAt)).not.toBeNull()
  const emailInvite2 = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: empId, revokedAt: null } }))
  expect(emailInvite2.email).toBe(changedEmail)

  // 4. Deactivate unactivated employee -> revokes outstanding invitations; reactivate -> issues a new invitation.
  await api.patch(`${root}/employees/${empId}/status`).set({ ...headers, Cookie: ownerCookie }).send({ active: false }).expect(200)
  expect(await run(tx => tx.invitation.findUniqueOrThrow({ where: { id: emailInvite2.id } })).then(i => i.revokedAt)).not.toBeNull()
  const deactivatedStatus = await api.get(`${root}/employees/${empId}/invitation`).set('Cookie', ownerCookie).expect(200)
  expect(deactivatedStatus.body).toMatchObject({ status: 'revoked', resendPermitted: false })

  await api.patch(`${root}/employees/${empId}/status`).set({ ...headers, Cookie: ownerCookie }).send({ active: true }).expect(200)
  const reactivatedInvite = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: empId, revokedAt: null } }))
  expect(reactivatedInvite.id).not.toBe(emailInvite2.id)
  const reactivatedStatus = await api.get(`${root}/employees/${empId}/invitation`).set('Cookie', ownerCookie).expect(200)
  expect(reactivatedStatus.body).toMatchObject({ status: 'pending', resendPermitted: true, deliveryStatus: 'queued' })

  // 5. Wrong password on existing ACTIVE user rolls back completely and leaves invitation usable; competing tokens serialize cleanly.
  const activeWorkerEmail = `${randomUUID()}@p40-active.test`
  await db.user.create({ data: { email: activeWorkerEmail, fullName: 'Active Worker', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const activeEmp = await run((tx, c) => employees.save(tx, c, {
    email: activeWorkerEmail, fullName: 'Active Worker', employeeCode: 'AW-1', position: 'Staff', role: 'employee',
  }))
  const activeS1 = new URL((await run((tx, c) => employees.invite(tx, c, activeEmp.id, true)))!.activationLink).searchParams.get('token')!
  const activeS2 = new URL((await run((tx, c) => employees.invite(tx, c, activeEmp.id, true)))!.activationLink).searchParams.get('token')!

  const wrongPw = await api.post('/api/v1/auth/accept-invitation').set(headers).send({ token: activeS1, password: 'wrong-password-1234' }).expect(400)
  expect(wrongPw.body.error.code).toBe('INVITATION_INVALID')
  expect(await run(tx => tx.employee.findUniqueOrThrow({ where: { id: activeEmp.id } }))).toMatchObject({ status: 'invited', membershipId: null })

  // Competing acceptance across two distinct valid tokens for the same employee: one wins, the other gets INVITATION_REVOKED.
  const race = await Promise.allSettled([
    invitations.redeem(activeS1, password),
    invitations.redeem(activeS2, password),
  ])
  expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const rejected = race.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
  expect(rejected.reason).toMatchObject({ code: 'INVITATION_REVOKED' })
  expect(await run(tx => tx.invitation.count({ where: { employeeId: activeEmp.id, acceptedAt: null, revokedAt: null } }))).toBe(0)
  const finalStatus = await api.get(`${root}/employees/${activeEmp.id}/invitation`).set('Cookie', ownerCookie).expect(200)
  expect(finalStatus.body).toMatchObject({ status: 'accepted', resendPermitted: false })

  // Deactivating and reactivating an already-activated employee preserves accepted state and does not issue a new invite.
  await api.patch(`${root}/employees/${activeEmp.id}/status`).set({ ...headers, Cookie: ownerCookie }).send({ active: false }).expect(200)
  await api.patch(`${root}/employees/${activeEmp.id}/status`).set({ ...headers, Cookie: ownerCookie }).send({ active: true }).expect(200)
  expect((await api.get(`${root}/employees/${activeEmp.id}/invitation`).set('Cookie', ownerCookie).expect(200)).body)
    .toMatchObject({ status: 'accepted', resendPermitted: false })

  // 6. Cross-tenant token tampering and non-owner role restrictions are denied.
  const tampered = `${randomUUID()}.${activeS1.split('.')[1]}`
  expect((await api.post('/api/v1/auth/invitation').set(headers).send({ token: tampered }).expect(400)).body.error.code).toBe('INVITATION_INVALID')
  const workerCookie = await login(activeWorkerEmail)
  await api.get(`${root}/employees/${activeEmp.id}/invitation`).set('Cookie', workerCookie).expect(403)
  await api.post(`${root}/employees/${empId}/invitation`).set({ ...headers, Cookie: workerCookie }).expect(403)
  await api.post(`${root}/employees/${empId}/activation-link`).set({ ...headers, Cookie: workerCookie }).expect(403)

  // 7. Expired invitation cannot be accepted either (DB-clock check on accept).
  const expInvite = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: pendingEmp.id, tokenHash: digest(pendingShareToken) } }))
  await run(tx => tx.invitation.update({ where: { id: expInvite.id }, data: { expiresAt: new Date(Date.now() - 1000) } }))
  const expAccept = await api.post('/api/v1/auth/accept-invitation').set(headers).send({ token: pendingShareToken, password }).expect(400)
  expect(expAccept.body.error.code).toBe('INVITATION_EXPIRED')
}, 120_000)
