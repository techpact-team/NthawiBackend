import { INestApplication } from '@nestjs/common'
import request from 'supertest'
import { createApp } from '../src/http'
import { expectOpenApiResponse } from './openapi-response.helper'

describe('real PostgreSQL/PostGIS startup', () => {
  let app: INestApplication
  beforeAll(async () => {
    if (!new URL(process.env.DATABASE_URL ?? '').pathname.endsWith('_test')) throw Error('Use an isolated *_test database.')
    app = await createApp()
    await app.init()
  })
  afterAll(async () => { await app?.close() })
  it.each(['live', 'ready'])('serves %s', async (probe) => {
    const response = await request(app.getHttpServer()).get(`/api/v1/health/${probe}`).expect(200, { status: 'ok' })
    expectOpenApiResponse(probe === 'live' ? 'HealthController_live' : 'HealthController_ready', 200, response.body)
  })
  it.each(['X-Nthawi-Request', 'X-WorkSure-Request'])('allows credentialed preflight with %s from the client origin', async header => {
    await request(app.getHttpServer()).options('/api/v1/auth/login')
      .set('Origin', process.env.APP_ORIGIN!)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', `content-type,${header}`)
      .expect(204)
      .expect('Access-Control-Allow-Origin', process.env.APP_ORIGIN!)
      .expect('Access-Control-Allow-Credentials', 'true')
      .expect('Access-Control-Allow-Headers', new RegExp(header, 'i'))
  })
  it('requires both the configured origin and a request header for writes', async () => {
    await request(app.getHttpServer()).post('/api/v1/auth/login')
      .set('Origin', 'https://other.test').set('X-Nthawi-Request', '1').expect(403)
    await request(app.getHttpServer()).post('/api/v1/auth/login')
      .set('Origin', process.env.APP_ORIGIN!).expect(403)
  })
})
