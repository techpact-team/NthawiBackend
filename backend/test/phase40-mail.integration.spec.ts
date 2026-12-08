import { createServer, Server, Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { AuthMail } from '../src/modules/auth/mail'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { Employees } from '../src/modules/workforce/employees.service'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Prisma } from '@prisma/client'

let app: Awaited<ReturnType<typeof createApp>>

beforeAll(async () => {
  if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database')
  app = await createApp()
  await app.init()
})
afterAll(async () => { await app?.close() })

/** Minimal SMTP endpoint whose DATA reply code can be changed between attempts. */
function smtpStub() {
  let code = '250'
  let server: Server
  const sockets = new Set<Socket>()
  const start = async () => {
    server = createServer(socket => {
      sockets.add(socket)
      let inData = false
      socket.write('220 stub ESMTP\r\n')
      socket.on('data', chunk => {
        const text = chunk.toString()
        if (inData) {
          if (text.includes('\r\n.\r\n')) { inData = false; socket.write(`${code} queued\r\n`) }
          return
        }
        for (const line of text.split('\r\n').filter(Boolean)) {
          const command = line.split(' ')[0].toUpperCase()
          if (command === 'EHLO' || command === 'HELO') socket.write('250-stub\r\n250 HELP\r\n')
          else if (command === 'AUTH') socket.write('235 ok\r\n')
          else if (command === 'DATA') { inData = true; socket.write('354 go ahead\r\n') }
          else if (command === 'QUIT') { socket.write('221 bye\r\n'); socket.end() }
          else socket.write('250 ok\r\n')
        }
      })
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    return `smtp://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  }
  return { start, reply: (value: string) => { code = value },
    stop: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

async function deliverUntil(db: Database, mail: AuthMail, id: string, predicate: (row: { status: string }) => boolean) {
  for (let i = 0; i < 12; i++) {
    await mail.deliver()
    const row = await db.authMail.findUniqueOrThrow({ where: { id }, select: { status: true } })
    if (predicate(row)) return row.status
    await db.authMail.update({ where: { id }, data: { availableAt: new Date(0), status: 'queued' } })
  }
  throw Error('Mail job did not reach the expected state')
}

it('delivers a professional invitation to Mailpit and records provider acceptance without claiming recipient delivery', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees), mail = app.get(AuthMail)
  await db.authMail.deleteMany({})
  const password = randomUUID(), hash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const worker = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Invitee Name', status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Mailpit workspace')
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const employee = await run((tx, c) => employees.save(tx, c, { email: worker.email, fullName: worker.fullName,
    employeeCode: randomUUID(), position: 'Staff', role: 'employee' }))
  const queued = await db.authMail.findFirstOrThrow({ where: { kind: 'invitation' } })
  expect(queued.status).toBe('queued')
  for (let i = 0; i < 20; i++) {
    await mail.deliver()
    if ((await db.authMail.findUniqueOrThrow({ where: { id: queued.id } })).status === 'accepted') break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const accepted = await db.authMail.findUniqueOrThrow({ where: { id: queued.id } })
  expect(accepted).toMatchObject({ status: 'accepted', providerMessageId: expect.any(String), lastError: null })
  const base = process.env.MAILPIT_TEST_URL ?? 'http://127.0.0.1:58025'
  const query = new URLSearchParams({ query: `to:${worker.email}` })
  const search = await (await fetch(`${base}/api/v1/search?${query}`)).json() as { messages: { ID: string }[] }
  expect(search.messages.length).toBeGreaterThan(0)
  const message = await (await fetch(`${base}/api/v1/message/${search.messages[0].ID}`)).json() as {
    Subject: string; Text: string; HTML: string; Headers: Record<string, string>
  }
  expect(message.Subject).toContain('Mailpit workspace')
  for (const fragment of ['Invitee Name', 'Mailpit workspace', '48 hours', 'Activate account', '/invitation?token=', 'ask your employer']) {
    expect(`${message.Text}\n${message.HTML}`).toContain(fragment)
  }
  expect(message.HTML).toContain('<a href=')
  expect(message.Text).not.toContain('<a href=')
  const status = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id } }))
  expect(status).toMatchObject({ deliveryStatus: 'accepted', lastFailureReason: null })
  expect(status.providerMessageId).toBeTruthy()
  const delivery = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id, invitationId: status.id },
    select: { status: true, providerMessageId: true } })
  expect(delivery).toMatchObject({ status: 'accepted', providerMessageId: expect.any(String) })

  // Generating a shared link must not invalidate the original email.
  const emailToken = message.Text.match(/\/invitation\?token=([0-9a-f-]{36}\.M[A-Za-z0-9_-]{43})/)?.[1]
  expect(emailToken).toBeDefined()
  const shared = await run((tx, c) => employees.invite(tx, c, employee.id, true))
  const sharedToken = new URL(shared!.activationLink).searchParams.get('token')!
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
  for (const token of [emailToken, sharedToken]) {
    await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers).send({ token }).expect(200)
  }
  await request(app.getHttpServer()).post('/api/v1/auth/accept-invitation').set(headers)
    .send({ token: emailToken, password }).expect(204)
  const revoked = await request(app.getHttpServer()).post('/api/v1/auth/invitation').set(headers)
    .send({ token: sharedToken }).expect(409)
  expect(revoked.body.error.code).toBe('INVITATION_REVOKED')
}, 120_000)

it('classifies temporary and permanent failures, retries with the same token and recovers sending rows', async () => {
  const db = app.get(Database), mail = app.get(AuthMail), original = process.env.SMTP_URL!
  const stub = smtpStub()
  const url = await stub.start()
  process.env.SMTP_URL = url
  try {
    await db.authMail.deleteMany({})
    const enqueue = async (key: string) => {
      await db.$transaction((tx: Prisma.TransactionClient) => mail.enqueueMessage(tx, {
        to: `recipient-${randomUUID()}@p40.test`, subject: 'Phase 40 check', text: 'Verification body',
      }, { idempotencyKey: key }))
      return db.authMail.findUniqueOrThrow({ where: { idempotencyKey: key }, select: { id: true } })
    }
    const key = `test:${randomUUID()}`
    await enqueue(key)
    await enqueue(key)
    expect(await db.authMail.count({ where: { idempotencyKey: key } })).toBe(1)
    const job = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: key }, select: { id: true, ciphertext: true } })

    stub.reply('450')
    expect(await deliverUntil(db, mail, job.id, row => row.status === 'temporary_failure')).toBe('temporary_failure')
    expect((await db.authMail.findUniqueOrThrow({ where: { id: job.id } })).lastError).toContain('SMTP_450')
    // The encrypted payload, and therefore the activation token inside it, is unchanged.
    expect((await db.authMail.findUniqueOrThrow({ where: { id: job.id } })).ciphertext).toBe(job.ciphertext)

    stub.reply('250')
    expect(await deliverUntil(db, mail, job.id, row => row.status === 'accepted')).toBe('accepted')

    const permanentKey = `test:${randomUUID()}`
    await enqueue(permanentKey)
    const permanent = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: permanentKey }, select: { id: true } })
    stub.reply('550')
    expect(await deliverUntil(db, mail, permanent.id, row => row.status === 'permanent_failure')).toBe('permanent_failure')
    expect((await db.authMail.findUniqueOrThrow({ where: { id: permanent.id } })).lastError).toContain('SMTP_550')

    const stuckKey = `test:${randomUUID()}`
    await enqueue(stuckKey)
    const stuck = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: stuckKey }, select: { id: true } })
    await db.authMail.update({ where: { id: stuck.id }, data: { status: 'sending', sentAt: new Date(Date.now() - 600_000), availableAt: new Date(0) } })
    stub.reply('250')
    expect(await deliverUntil(db, mail, stuck.id, row => row.status === 'accepted')).toBe('accepted')
  } finally {
    process.env.SMTP_URL = original
    await stub.stop()
  }
}, 120_000)

it('suppresses queued invitations that are revoked or expired before delivery', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees), mail = app.get(AuthMail)
  const hash = await hashPassword(randomUUID())
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner',
    status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Suppressed invitations')
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const base = process.env.MAILPIT_TEST_URL ?? 'http://127.0.0.1:58025'

  for (const reason of ['INVITATION_REVOKED', 'INVITATION_EXPIRED'] as const) {
    const worker = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Worker',
      status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
    // Invalidate in the creation transaction so that the worker never sees a live queued token.
    const invitation = await run(async (tx, c) => {
      const employee = await employees.save(tx, c, { email: worker.email, fullName: worker.fullName,
        employeeCode: randomUUID(), position: 'Staff', role: 'employee' })
      const record = await tx.invitation.findFirstOrThrow({ where: { employeeId: employee.id } })
      await tx.invitation.update({ where: { id: record.id }, data: reason === 'INVITATION_REVOKED'
        ? { revokedAt: new Date() } : { expiresAt: new Date(0) } })
      return record
    })
    const job = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id, invitationId: invitation.id } })
    for (let i = 0; i < 40; i++) {
      await mail.deliver()
      const row = await db.authMail.findUniqueOrThrow({ where: { id: job.id } })
      if (row.status === 'permanent_failure') break
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    expect(await db.authMail.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: 'permanent_failure', lastError: reason, acceptedAt: null, providerMessageId: null,
    })
    const query = new URLSearchParams({ query: `to:${worker.email}` })
    const search = await (await fetch(`${base}/api/v1/search?${query}`)).json() as { messages: { ID: string }[] }
    expect(search.messages).toHaveLength(0)
  }
}, 120_000)

it('suppresses accepted, modified, inactive-org and missing invitations while keeping auth mail working and enforcing MAX_ATTEMPTS', async () => {
  const db = app.get(Database), tenants = app.get(Tenants), employees = app.get(Employees), mail = app.get(AuthMail)
  const password = randomUUID(), hash = await hashPassword(password)
  const owner = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Owner',
    status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const org = await tenants.create(owner.id, 'Suppression matrix')
  const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)
  const base = process.env.MAILPIT_TEST_URL ?? 'http://127.0.0.1:58025'
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }

  const flushJob = async (id: string) => {
    for (let i = 0; i < 15; i++) {
      await mail.deliver()
      const row = await db.authMail.findUniqueOrThrow({ where: { id } })
      if (['accepted', 'permanent_failure', 'exhausted'].includes(row.status)) return row
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    throw Error(`Job ${id} did not reach terminal status`)
  }

  // 1. Already-accepted invitation email is suppressed before SMTP send.
  const worker1 = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Accepted',
    status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const emp1 = await run((tx, c) => employees.save(tx, c, {
    email: worker1.email, fullName: worker1.fullName, employeeCode: randomUUID(), position: 'Staff', role: 'employee',
  }))
  const inv1 = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: emp1.id } }))
  const job1 = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id, invitationId: inv1.id } })
  const share1 = await run((tx, c) => employees.invite(tx, c, emp1.id, true))
  const tokenS1 = new URL(share1!.activationLink).searchParams.get('token')!
  await request(app.getHttpServer()).post('/api/v1/auth/accept-invitation').set(headers).send({ token: tokenS1, password }).expect(204)
  // Mark inv1 accepted directly as well to test INVITATION_ALREADY_USED branch specifically.
  await run(tx => tx.invitation.update({ where: { id: inv1.id }, data: { acceptedAt: new Date(), revokedAt: null } }))
  const res1 = await flushJob(job1.id)
  expect(res1).toMatchObject({ status: 'permanent_failure', lastError: 'INVITATION_ALREADY_USED', acceptedAt: null, providerMessageId: null })
  expect((await (await fetch(`${base}/api/v1/search?${new URLSearchParams({ query: `to:${worker1.email}` })}`)).json() as { messages: unknown[] }).messages).toHaveLength(0)

  // 2. Changed employee role/email mismatch without revocation is suppressed with INVITATION_INVALID.
  const worker2 = await db.user.create({ data: { email: `${randomUUID()}@p40.test`, fullName: 'Mismatch',
    status: 'ACTIVE', passwordHash: hash, emailVerifiedAt: new Date() } })
  const emp2 = await run((tx, c) => employees.save(tx, c, {
    email: worker2.email, fullName: worker2.fullName, employeeCode: randomUUID(), position: 'Staff', role: 'employee',
  }))
  const inv2 = await run(tx => tx.invitation.findFirstOrThrow({ where: { employeeId: emp2.id } }))
  const job2 = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id, invitationId: inv2.id } })
  await run(tx => tx.employee.update({ where: { id: emp2.id }, data: { role: 'supervisor' } }))
  const res2 = await flushJob(job2.id)
  expect(res2).toMatchObject({ status: 'permanent_failure', lastError: 'INVITATION_INVALID', acceptedAt: null })

  // 3. Missing invitation record is suppressed with INVITATION_INVALID.
  const missingKey = `missing:${randomUUID()}`
  await db.$transaction((tx: Prisma.TransactionClient) => mail.enqueueMessage(tx, {
    to: `missing-${randomUUID()}@p40.test`, subject: 'Missing invite', text: 'Ignored',
  }, { kind: 'invitation', organisationId: org.id, invitationId: randomUUID(), idempotencyKey: missingKey }))
  const missingJob = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: missingKey }, select: { id: true } })
  expect(await flushJob(missingJob.id)).toMatchObject({ status: 'permanent_failure', lastError: 'INVITATION_INVALID', acceptedAt: null })

  // 4. Inactive organisation suppresses queued invitation email.
  const suspendedOrg = await tenants.create(owner.id, 'Suspended mail org')
  const worker4Email = `${randomUUID()}@p40.test`
  const inv4 = await tenants.run(owner.id, suspendedOrg.id, async (tx, c) => {
    const e = await employees.save(tx, c, {
      email: worker4Email, fullName: 'Suspended Org Worker', employeeCode: randomUUID(), position: 'Staff', role: 'employee',
    })
    return tx.invitation.findFirstOrThrow({ where: { employeeId: e.id } })
  })
  const job4 = await db.authMail.findFirstOrThrow({ where: { organisationId: suspendedOrg.id, invitationId: inv4.id } })
  await tenants.run(owner.id, suspendedOrg.id, tx => tx.organisation.update({ where: { id: suspendedOrg.id }, data: { status: 'SUSPENDED' } }))
  expect(await flushJob(job4.id)).toMatchObject({ status: 'permanent_failure', lastError: 'INVITATION_INVALID', acceptedAt: null })

  // 5. Ordinary auth email remains unaffected and reaches Mailpit, and brand-new invitee email creates an active verified user.
  const authTo = `${randomUUID()}@p40-auth.test`, authKey = `auth:${randomUUID()}`
  await db.$transaction((tx: Prisma.TransactionClient) => mail.enqueue(tx, authTo, 'Ordinary auth notice', '/verify?token=ok', { idempotencyKey: authKey }))
  const authJob = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: authKey } })
  expect(await flushJob(authJob.id)).toMatchObject({ status: 'accepted' })
  const authSearch = await (await fetch(`${base}/api/v1/search?${new URLSearchParams({ query: `to:${authTo}` })}`)).json() as { messages: unknown[] }
  expect(authSearch.messages.length).toBeGreaterThan(0)

  const newUserEmail = `${randomUUID()}@p40-brandnew.test`
  await run((tx, c) => employees.save(tx, c, {
    email: newUserEmail, fullName: 'Brand New User', employeeCode: randomUUID(), position: 'Staff', role: 'employee',
  }))
  const newUserJob = await db.authMail.findFirstOrThrow({ where: { organisationId: org.id }, orderBy: { availableAt: 'desc' },
    take: 1, select: { id: true } })
  // Wait specifically for the job whose decrypted message targets newUserEmail (find via Mailpit).
  void newUserJob
  let brandNewToken: string | undefined
  for (let i = 0; i < 20; i++) {
    await mail.deliver()
    const found = await (await fetch(`${base}/api/v1/search?${new URLSearchParams({ query: `to:${newUserEmail}` })}`)).json() as { messages: { ID: string }[] }
    if (found.messages.length) {
      const msg = await (await fetch(`${base}/api/v1/message/${found.messages[0].ID}`)).json() as { Text: string }
      brandNewToken = msg.Text.match(/\/invitation\?token=([0-9a-f-]{36}\.M[A-Za-z0-9_-]{43})/)?.[1]
      if (brandNewToken) break
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  expect(brandNewToken).toBeDefined()
  await request(app.getHttpServer()).post('/api/v1/auth/accept-invitation').set(headers)
    .send({ token: brandNewToken, password }).expect(204)
  expect(await db.user.findUniqueOrThrow({ where: { email: newUserEmail } })).toMatchObject({
    status: 'ACTIVE', emailVerifiedAt: expect.any(Date),
  })

  // 6. Temporary SMTP failure exhausts at MAX_ATTEMPTS (8), and stuck sending row at MAX_ATTEMPTS recovers to exhausted.
  const original = process.env.SMTP_URL!
  const stub = smtpStub()
  process.env.SMTP_URL = await stub.start()
  try {
    stub.reply('450')
    const maxKey = `max:${randomUUID()}`
    await db.$transaction((tx: Prisma.TransactionClient) => mail.enqueueMessage(tx, {
      to: `retry-${randomUUID()}@p40.test`, subject: 'Max retry check', text: 'Body',
    }, { idempotencyKey: maxKey }))
    const maxJob = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: maxKey } })
    await db.authMail.update({ where: { id: maxJob.id }, data: { attempts: 7, availableAt: new Date(0) } })
    expect(await deliverUntil(db, mail, maxJob.id, r => r.status === 'exhausted')).toBe('exhausted')
    expect(await db.authMail.findUniqueOrThrow({ where: { id: maxJob.id } })).toMatchObject({
      attempts: 8, status: 'exhausted', lastError: expect.stringContaining('SMTP_450'),
    })

    const stuckMaxKey = `stuck-max:${randomUUID()}`
    await db.$transaction((tx: Prisma.TransactionClient) => mail.enqueueMessage(tx, {
      to: `stuck-max-${randomUUID()}@p40.test`, subject: 'Stuck max check', text: 'Body',
    }, { idempotencyKey: stuckMaxKey }))
    const stuckMax = await db.authMail.findUniqueOrThrow({ where: { idempotencyKey: stuckMaxKey } })
    await db.authMail.update({ where: { id: stuckMax.id }, data: {
      status: 'sending', attempts: 8, sentAt: new Date(Date.now() - 600_000), availableAt: new Date(0),
    } })
    await mail.deliver()
    expect(await db.authMail.findUniqueOrThrow({ where: { id: stuckMax.id } })).toMatchObject({ status: 'exhausted', attempts: 8 })
  } finally {
    process.env.SMTP_URL = original
    await stub.stop()
  }
}, 120_000)
