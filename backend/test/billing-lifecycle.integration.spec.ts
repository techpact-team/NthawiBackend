import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import request from 'supertest'
import { createApp } from '../src/http'
import { Database } from '../src/database/database.module'
import { Tenants } from '../src/database/tenant'
import { hashPassword } from '../src/modules/auth/auth.service'
import { provisionAdmin } from '../src/modules/auth/provision-admin'
import { expectOpenApiResponse } from './openapi-response.helper'

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function generateTotp(secret: string): string {
  const bits = [...secret]
    .map(c => alphabet.indexOf(c).toString(2).padStart(5, '0'))
    .join('')

  const key = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map(b => parseInt(b, 2))
  )

  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))

  const digest = createHmac('sha1', key).update(counter).digest()
  const offset = digest[digest.length - 1] & 15
  const number = digest.readUInt32BE(offset) & 0x7fffffff

  return String(number % 1000000).padStart(6, '0')
}

it('confirms and rejects manual payments using a valid MFA administrator session', async () => {

  // Never execute against the development database.
  const appUrl = new URL(process.env.DATABASE_URL ?? '')
  const migrationUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '')

  if (
    !appUrl.pathname.endsWith('_test') ||
    migrationUrl.pathname !== appUrl.pathname ||
    migrationUrl.host !== appUrl.host ||
    !['localhost', '127.0.0.1'].includes(appUrl.hostname)
  ) {
    throw Error('Use an isolated local test database')
  }

  const app = await createApp()

  try {
    await app.init()

    const plans = await request(app.getHttpServer()).get('/api/v1/plans').expect(200)
    expectOpenApiResponse('PlansController_plans', 200, plans.body)
    expect(plans.body.find((item: { id: string }) => item.id === 'starter').monthlyPrice).toBe(12500)

    const db = app.get(Database)
    const tenants = app.get(Tenants)
    const password = randomUUID()
    const passwordHash = await hashPassword(password)

    const headers = {
      Origin: process.env.APP_ORIGIN!,
      'X-Nthawi-Request': '1'
    }

    const createUser = (fullName: string) => db.user.create({
      data: {
        email: `${randomUUID()}@example.test`,
        fullName,
        passwordHash,
        status: 'ACTIVE',
        emailVerifiedAt: new Date()
      }
    })

    const owner = await createUser('Billing Test Owner')
    const administrator = await createUser('Billing Test Administrator')

    const org = await tenants.create(owner.id, 'Billing Lifecycle Test')

    // Provision only the disposable test administrator.
    const secret = Array.from(
      randomBytes(32),
      n => alphabet[n % 32]
    ).join('')

    const operator = { MIGRATION_DATABASE_URL: migrationUrl.href, ADMIN_EMAIL: administrator.email, ADMIN_TOTP_SECRET: secret }
    await provisionAdmin(operator)

    const server = app.getHttpServer()

    // Authenticate organisation owner.
    const ownerLogin = await request(server)
      .post('/api/v1/auth/login')
      .set(headers)
      .send({ email: owner.email, password })
      .expect(200)

    const ownerCookie = ownerLogin.headers['set-cookie'][0].split(';')[0]

    const adminHeaders={...headers,Origin:process.env.ADMIN_ORIGIN!}
    const ordinary=await request(server).post('/api/v1/auth/login').set(headers)
      .send({email:administrator.email,password}).expect(200)
    expect(ordinary.body.platformAdmin).toBe(false)
    const ordinaryCookie=ordinary.headers['set-cookie'][0].split(';')[0]
    await request(server).get('/api/v1/platform/health').set(adminHeaders)
      .set('Cookie',ordinaryCookie.replace('ws_session','ws_admin_session')).expect(401)
    await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({email:administrator.email,password}).expect(400)
    const otp = generateTotp(secret)
    await request(server).post('/api/v1/platform/auth/login').set(headers)
      .send({email:administrator.email,password,otp}).expect(403)
    await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({email:owner.email,password,otp}).expect(401)
    const wrongAdminPassword = await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({email:administrator.email,password:`${password}-wrong`,otp:generateTotp(secret)}).expect(401)
    const unknownAdmin = await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({email:`${randomUUID()}@unknown.test`,password,otp:generateTotp(secret)}).expect(401)
    expect(wrongAdminPassword.body.error).toEqual(unknownAdmin.body.error)
    const adminLogin = await request(server)
      .post('/api/v1/platform/auth/login')
      .set(adminHeaders)
      .send({
        email: administrator.email,
        password,
        otp
      })
      .expect(200)

    const adminCookie = adminLogin.headers['set-cookie'][0].split(';')[0]
    expect(adminCookie).toMatch(/^ws_admin_session=/)
    expect(adminLogin.headers['set-cookie'][0]).toContain('Path=/api/v1/platform')
    expect(adminLogin.headers['set-cookie'][0]).toContain('HttpOnly')
    expect(adminLogin.headers['set-cookie'][0]).toContain('SameSite=Strict')
    await request(server).get('/api/v1/auth/me').set('Cookie',adminCookie.replace('ws_admin_session','ws_session')).expect(401)
    await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: administrator.email, password, otp }).expect(401)

    const root = `/api/v1/organisations/${org.id}`

    const subscription = async () => {
      const response = await request(server)
        .get(`${root}/subscription`)
        .set('Cookie', ownerCookie)
        .expect(200)

      return response.body
    }

    const before = await subscription()

    // Verify administrator directory access.
    const directory = await request(server)
      .get('/api/v1/platform/organisations')
      .set(adminHeaders)
      .set('Cookie', adminCookie)
      .expect(200)

    expect(directory.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: org.id })
    ]))
    expectOpenApiResponse('PlatformController_orgs', 200, directory.body)

    // Submit payment.
    const payment = {
      planId: 'starter',
      method: 'bank_transfer',
      reference: randomUUID()
    }

    const submit = (input: typeof payment) => request(server)
      .post(`${root}/payments`)
      .set(headers)
      .set('Cookie', ownerCookie)
      .send(input)

    const first = await submit(payment).expect(201)
    expectOpenApiResponse('WorkspaceOperations_submit', 201, first.body)

    expect(first.body).toMatchObject({
      planId: 'starter',
      amount: 12500,
      status: 'awaiting_confirmation'
    })

    expect(await subscription()).toEqual(before)

    // Repeated submission must return the same payment.
    const retry = await submit(payment).expect(201)

    expect(retry.body.id).toBe(first.body.id)

    const reviewPath = `/api/v1/platform/payments/${first.body.id}/review`

    // Organisation owner must not confirm payments.
    await request(server)
      .post(reviewPath)
      .set(headers)
      .set('Cookie', ownerCookie)
      .send({ decision: 'confirmed' })
      .expect(403)

    // Administrator confirms payment.
    const confirmed = await request(server)
      .post(reviewPath)
      .set(adminHeaders)
      .set('Cookie', adminCookie)
      .send({ decision: 'confirmed' })
      .expect(201)

    expectOpenApiResponse('PlatformController_review', 201, confirmed.body)

    expect(confirmed.body.status).toBe('confirmed')

    const activated = await subscription()

    expect(activated).toMatchObject({
      planId: 'starter',
      status: 'active'
    })

    const baseline = Math.max(
      Date.now(),
      before.currentPeriodEnd
        ? Date.parse(before.currentPeriodEnd)
        : 0
    )

    const extension = Date.parse(activated.currentPeriodEnd) - baseline

    expect(extension).toBeGreaterThan(27 * 86400000)
    expect(extension).toBeLessThan(32 * 86400000)

    // Repeated confirmation must not extend subscription twice.
    await request(server)
      .post(reviewPath)
      .set(adminHeaders)
      .set('Cookie', adminCookie)
      .send({ decision: 'confirmed' })
      .expect(201)

    expect(await subscription()).toEqual(activated)

    // A confirmed decision cannot be reversed.
    await request(server)
      .post(reviewPath)
      .set(adminHeaders)
      .set('Cookie', adminCookie)
      .send({ decision: 'rejected' })
      .expect(409)

    // Reject a separate payment.
    const second = await submit({
      planId: 'growth',
      method: 'bank_transfer',
      reference: randomUUID()
    }).expect(201)

    const rejected = await request(server)
      .post(`/api/v1/platform/payments/${second.body.id}/review`)
      .set(adminHeaders)
      .set('Cookie', adminCookie)
      .send({ decision: 'rejected' })
      .expect(201)

    expect(rejected.body.status).toBe('rejected')

    // Rejection must preserve the active subscription.
    expect(await subscription()).toEqual(activated)

    // Rotation rejects a reused secret. A successful rotation invalidates the old session.
    await expect(provisionAdmin({ ...operator, ADMIN_MFA_ACTION: 'rotate' })).rejects.toThrow()
    await request(server).get('/api/v1/platform/health').set(adminHeaders).set('Cookie', adminCookie).expect(200)
    const replacement = Array.from(randomBytes(32), n => alphabet[n % 32]).join('')
    await provisionAdmin({ ...operator, ADMIN_MFA_ACTION: 'rotate', ADMIN_TOTP_SECRET: replacement })
    await request(server).get('/api/v1/platform/health').set(adminHeaders).set('Cookie', adminCookie).expect(401)
    const rotated = await request(server).post('/api/v1/platform/auth/login').set(adminHeaders)
      .send({ email: administrator.email, password, otp: generateTotp(replacement) }).expect(200)
    expect(rotated.body.id).toBe(administrator.id)
  } finally {
    await app.close()
  }

}, 60_000)
