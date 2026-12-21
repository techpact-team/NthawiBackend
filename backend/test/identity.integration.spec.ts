import { randomUUID } from 'node:crypto'
import { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { createApp } from '../src/http'
import { AuthMail } from '../src/modules/auth/mail'
import { Database } from '../src/database/database.module'
import { digest } from '../src/common/secrets'
import { expectOpenApiResponse } from './openapi-response.helper'

describe('verified identity and session lifecycle', () => {
  let app: INestApplication
  const email = `${randomUUID()}@example.test`
  const password = randomUUID()
  const headers = { Origin: process.env.APP_ORIGIN!, 'X-Nthawi-Request': '1' }
  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use a test database')
    app = await createApp()
    await app.init()
  })
  afterAll(async () => { await app?.close() })
  const post = (path: string) => request(app.getHttpServer()).post(`/api/v1/auth/${path}`).set(headers)
  async function mailToken(subject: string) {
    const base = process.env.MAILPIT_TEST_URL ?? 'http://127.0.0.1:58025'
    const query = new URLSearchParams({ query: `to:${email} subject:"${subject}"` })
    for(let attempt=0;attempt<30;attempt++) {
      await app.get(AuthMail).deliver()
      const { messages } = await (await fetch(`${base}/api/v1/search?${query}`)).json() as { messages: { ID: string }[] }
      if(messages.length) {
        const { Text } = await (await fetch(`${base}/api/v1/message/${messages[0].ID}`)).json() as { Text: string }
        return /token=([\w-]+)/.exec(Text)![1]
      }
      await new Promise(resolve=>setTimeout(resolve,100))
    }
    throw Error('Expected transactional message was not delivered')
  }
  it('delivers one-time links, requires activation and revokes sessions after reset and logout', async () => {
    const anonymous = await request(app.getHttpServer()).get('/api/v1/auth/me').expect(401)
    expectOpenApiResponse('AuthController_me', 401, anonymous.body)
    await post('register').send({ fullName: 'Identity Test', email, password }).expect(202)
    await post('login').send({ email, password }).expect(401)
    const token = await mailToken('Activate your nthawi account')
    await post('verify-email').send({ token, password }).expect(204)
    await post('verify-email').send({ token, password }).expect(400)
    const login = await post('login').send({ email, password }).expect(200)
    expectOpenApiResponse('AuthController_login', 200, login.body)
    expect(login.headers['set-cookie'][0]).toContain('HttpOnly')
    const cookie = login.headers['set-cookie'][0].split(';')[0]
    const current = await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', cookie).expect(200)
    expectOpenApiResponse('AuthController_me', 200, current.body)
    const db = app.get(Database)
    const where = { tokenHash: digest(cookie.slice('ws_session='.length)) }
    const started = new Date(Date.now() - 13 * 3600_000)
    await db.session.update({ where, data: { createdAt: started, expiresAt: new Date(Date.now() + 600_000) } })
    const renewed = await post('renew').set('Cookie', cookie).expect(204)
    expect(renewed.headers['set-cookie'][0]).toContain('HttpOnly')
    const renewedSession = await db.session.findUniqueOrThrow({ where })
    expect(renewedSession.expiresAt.getTime()).toBe(started.getTime() + 24 * 3600_000)
    expect(renewedSession.createdAt).toEqual(started)
    await post('forgot-password').send({ email }).expect(202)
    const reset = { token: await mailToken('Reset your nthawi password'), password: randomUUID() }
    const resetResponses = await Promise.all([post('reset-password').send(reset), post('reset-password').send(reset)])
    expect(resetResponses.map(response => response.status).sort()).toEqual([204, 400])
    await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', cookie).expect(401)
    await post('renew').set('Cookie', cookie).expect(401)
    const second = await post('login').send({ email, password: reset.password }).expect(200)
    const rotated = second.headers['set-cookie'][0].split(';')[0]
    await request(app.getHttpServer()).post('/api/v1/auth/logout')
      .set({ Origin: process.env.APP_ORIGIN!, 'X-WorkSure-Request': '1', Cookie: rotated }).expect(204)
    await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', rotated).expect(401)

    const loginAgain = async () => {
      const response = await post('login').send({ email, password: reset.password }).expect(200)
      return (response.headers['set-cookie'][0] as string).split(';')[0]
    }
    const expired = await loginAgain()
    await app.get(Database).session.update({ where: { tokenHash: digest(expired.slice('ws_session='.length)) },
      data: { expiresAt: new Date(Date.now() - 1000) } })
    await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', expired).expect(401)
    await post('renew').set('Cookie', expired).expect(401)
    const active = await loginAgain()
    await post('deactivate').set('Cookie', active).send({ password: reset.password }).expect(204)
    await request(app.getHttpServer()).get('/api/v1/auth/me').set('Cookie', active).expect(401)
    await post('login').send({ email, password: reset.password }).expect(401)
  }, 30_000)
})
