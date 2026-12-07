import { createServer, Server, Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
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
