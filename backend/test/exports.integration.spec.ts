import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants, Tx, Workspace } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { Employees } from '../src/modules/workforce/employees.service'
import { Workplaces } from '../src/modules/workforce/workplaces.service'
import { Invitations } from '../src/modules/workforce/invitations.service'
import { Schedules } from '../src/modules/schedules/schedules.module'
import { generateShifts } from '../src/modules/schedules/shifts'

it('exports scoped attendance, saves metadata, signs a download and fails safely without storage', async () => {
  const dbUrl = new URL(process.env.DATABASE_URL ?? '')
  if (!dbUrl.pathname.endsWith('_test') || !['127.0.0.1', 'localhost'].includes(dbUrl.hostname)) {
    throw Error('Use an isolated local test database')
  }

  // Loopback-only object storage fixture. This exercises the real AWS SDK,
  // but does NOT validate S3 signatures, IAM permissions or URL expiry.
  const objects = new Map<string, { body: Buffer; contentType: string; cacheControl: string }>()
  const storage = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'PUT') {
      if (!req.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) {
        res.writeHead(403).end()
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (chunk: Buffer) => chunks.push(chunk))
      req.on('end', () => {
        objects.set(url.pathname, {
          body: Buffer.concat(chunks),
          contentType: String(req.headers['content-type'] ?? ''),
          cacheControl: String(req.headers['cache-control'] ?? '')
        })
        res.writeHead(200, { ETag: '"fixture-etag"' }).end()
      })
    } else if (req.method === 'GET') {
      const object = objects.get(url.pathname)
      if (!object || !url.searchParams.has('X-Amz-Signature')) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, { 'Content-Type': object.contentType }).end(object.body)
    } else {
      res.writeHead(405).end()
    }
  })

  const settings: Record<string, string | undefined> = {
    STORAGE_BUCKET: 'nthawi-export-test',
    STORAGE_REGION: 'us-east-1',
    STORAGE_ENDPOINT: undefined,
    AWS_ACCESS_KEY_ID: 'nthawi-test-access-key',
    AWS_SECRET_ACCESS_KEY: 'nthawi-test-secret-key-only-for-loopback',
    AWS_SESSION_TOKEN: undefined,
    AWS_EC2_METADATA_DISABLED: 'true'
  }
  const previous = new Map(Object.keys(settings).map(key => [key, process.env[key]]))
  let app: Awaited<ReturnType<typeof createApp>> | undefined

  try {
    await new Promise<void>((resolve, reject) => {
      storage.once('error', reject)
      storage.listen(0, '127.0.0.1', resolve)
    })
    const endpoint = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`
    settings.STORAGE_ENDPOINT = endpoint

    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }

    app = await createApp()
    await app.init()
    const server = app.getHttpServer()
    const db = app.get(Database)
    const tenants = app.get(Tenants)
    const staff = app.get(Employees)
    const sites = app.get(Workplaces)
    const schedules = app.get(Schedules)
    const invitations = app.get(Invitations)
    const password = randomUUID()
    const passwordHash = await hashPassword(password)
    const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }

    const createUser = (name: string) => db.user.create({
      data: {
        email: `${randomUUID()}@example.test`, fullName: name, passwordHash,
        status: 'ACTIVE', emailVerifiedAt: new Date()
      }
    })
    const login = async (email: string) => {
      const result = await request(server).post('/api/v1/auth/login')
        .set(headers).send({ email, password }).expect(200)
      return result.headers['set-cookie'][0].split(';')[0]
    }

    const owner = await createUser('Export owner')
    const other = await createUser('Other export owner')
    const employee = await createUser('Export employee')
    const org = await tenants.create(owner.id, 'Export test A')
    const otherOrg = await tenants.create(other.id, 'Export test B')
    const run = <T>(work: (tx: Tx, c: Workspace) => Promise<T>) => tenants.run(owner.id, org.id, work)

    const workplace = await run((tx, c) => sites.save(tx, c, {
      name: 'Export office', address: 'Test', latitude: -13.95, longitude: 33.78, locationSource: 'MANUAL_MAP'
    }))
    const schedule = await run((tx, c) => schedules.save(tx, c, {
      name: 'Export schedule', days: [0, 1, 2, 3, 4, 5, 6],
      startTime: '07:00', endTime: '17:00', graceMinutes: 10, breakMinutes: 60
    }))
    const member = await run((tx, c) => staff.save(tx, c, {
      email: employee.email, fullName: 'Export employee', employeeCode: randomUUID(),
      position: 'Test', role: 'employee', workplaceId: workplace.id, scheduleId: schedule.id
    }))
    const invitation = await run((tx, c) => staff.invite(tx, c, member.id, true))
    await invitations.redeem(new URL(invitation!.activationLink).searchParams.get('token')!, password)

    const shift = await run(async tx => {
      await generateShifts(tx, org.id, member.id)
      return tx.plannedShift.findFirstOrThrow({
        where: { organisationId: org.id, employeeId: member.id },
        orderBy: { workDate: 'asc' }
      })
    })
    const date = shift.workDate.toISOString().slice(0, 10)
    const range = { from: date, to: date }
    const root = `/api/v1/organisations/${org.id}`
    const ownerCookie = await login(owner.email)
    const otherCookie = await login(other.email)
    const employeeCookie = await login(employee.email)

    const csv = await request(server).get(`${root}/reports/export`)
      .set('Cookie', ownerCookie).query(range).expect(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.headers['content-disposition']).toContain('attendance.csv')
    expect(csv.text).toContain('"Work date","Employee ID","Workplace ID"')
    expect(csv.text).toContain(member.id)
    expect(csv.text).toContain(workplace.id)

    const postExport = (cookie: string) => request(server).post(`${root}/exports`)
      .set(headers).set('Cookie', cookie).query(range)

    await postExport(employeeCookie).expect(403)
    expect(objects.size).toBe(0)

    const exported = await postExport(ownerCookie).expect(201)
    const id: string = exported.body.id
    expect(id).toMatch(/^[a-f0-9-]{36}$/i)
    const key = `organisations/${org.id}/exports/${id}.csv`
    const path = `/nthawi-export-test/${key}`
    const object = objects.get(path)
    expect(object).toBeDefined()
    expect(object!.contentType).toBe('text/csv')
    expect(object!.cacheControl).toBe('no-store')
    expect(object!.body.toString('utf8')).toContain('"Work date","Employee ID","Workplace ID"')
    expect(object!.body.toString('utf8')).toContain(member.id)
    expect(object!.body.toString('utf8')).toContain(workplace.id)

    const metadata = await run(tx => tx.storedFile.findFirstOrThrow({
      where: { id, organisationId: org.id }
    }))
    expect(metadata).toMatchObject({ id, objectKey: key, contentType: 'text/csv' })
    expect(Number(metadata.sizeBytes)).toBe(object!.body.length)

    const download = await request(server).get(`${root}/exports/${id}`)
      .set('Cookie', ownerCookie).expect(200)
    const signed = new URL(download.body.url)
    expect(signed.origin).toBe(endpoint)
    expect(signed.pathname).toBe(path)
    expect(signed.searchParams.get('X-Amz-Expires')).toBe('60')
    expect(signed.searchParams.get('X-Amz-Signature')).toBeTruthy()
    expect(signed.searchParams.get('response-content-disposition')).toContain('attendance.csv')
    const downloaded = await fetch(signed)
    expect(downloaded.status).toBe(200)
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(object!.body)

    const denied = await request(server).get(`${root}/exports/${id}`)
      .set('Cookie', otherCookie)
    expect([403, 404]).toContain(denied.status)
    const foreign = await request(server).get(`/api/v1/organisations/${otherOrg.id}/exports/${id}`)
      .set('Cookie', otherCookie)
    expect([403, 404]).toContain(foreign.status)
    await request(server).get(`${root}/exports/${id}`)
      .set('Cookie', employeeCookie).expect(403)
    await request(server).get(`${root}/exports/${id}`).expect(401)

    // Missing storage settings must not create a file or fall back to a cloud account.
    delete process.env.STORAGE_BUCKET
    await postExport(ownerCookie).expect(503)
    expect(objects.size).toBe(1)
    expect(await run(tx => tx.storedFile.count({ where: { organisationId: org.id } }))).toBe(1)
  } finally {
    try {
      await app?.close()
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      if (storage.listening) {
        await new Promise<void>((resolve, reject) => {
          storage.close(error => error ? reject(error) : resolve())
          storage.closeAllConnections()
        })
      }
    }
  }
}, 60_000)
