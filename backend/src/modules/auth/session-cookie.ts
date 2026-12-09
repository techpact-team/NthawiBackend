import type { CookieOptions } from 'express'

export const sessionLifetimeMs = 12 * 3600_000

export function sessionCookieOptions(production: boolean): CookieOptions {
  return { httpOnly: true, secure: production, sameSite: 'strict', path: '/api/v1' }
}

export function adminCookieOptions(production: boolean): CookieOptions {
  return { ...sessionCookieOptions(production), path: '/api/v1/platform' }
}
