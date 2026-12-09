import express from 'express'
import request from 'supertest'
import { trustedProxy } from '../src/config/trusted-proxy'
import { adminCookieOptions, sessionCookieOptions, sessionLifetimeMs } from '../src/modules/auth/session-cookie'

it('restricts forwarding to a configured socket peer and one upstream address', async () => {
  const app = express()
  app.get('/', (req, res) => res.json({ ip: req.ip }))
  app.set('trust proxy', trustedProxy())
  const direct = await request(app).get('/').set('X-Forwarded-For', '192.0.2.1').expect(200)
  expect(direct.body.ip).toMatch(/127\.0\.0\.1$/)
  app.set('trust proxy', trustedProxy('127.0.0.1'))
  const proxied = await request(app).get('/').set('X-Forwarded-For', '192.0.2.1, 192.0.2.2').expect(200)
  expect(proxied.body.ip).toBe('192.0.2.2')
  expect(() => trustedProxy('0.0.0.0/0')).toThrow()
  const trustCaddy = trustedProxy('127.0.0.1')
  expect(trustCaddy('::ffff:127.0.0.1',0)).toBe(true)
  expect(trustCaddy('127.0.0.1',1)).toBe(false)
  expect(trustCaddy('192.0.2.1',0)).toBe(false)
})

it('scopes production session cookies to HTTPS and the API path', () => {
  expect(sessionCookieOptions(true)).toEqual({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/v1' })
  expect(adminCookieOptions(true)).toEqual({ httpOnly: true, secure: true, sameSite: 'strict', path: '/api/v1/platform' })
  expect(adminCookieOptions(false).secure).toBe(false)
  expect(sessionLifetimeMs).toBe(43_200_000)
})
