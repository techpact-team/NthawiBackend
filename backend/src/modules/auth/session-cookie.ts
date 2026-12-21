import type { CookieOptions } from 'express'

export const sessionLifetimeMs = 12 * 3600_000

export function sessionCookieOptions(production: boolean): CookieOptions {
  return { httpOnly: true, secure: production, sameSite: 'strict', path: '/api/v1' }
}

export function adminCookieOptions(production: boolean): CookieOptions {
  return { ...sessionCookieOptions(production), path: '/api/v1/platform' }
}

// Only ordinary sessions renew. Never move the original login time used by WebAuthn.
export const absoluteLifetimeMs = 24 * 3600_000
export function renewalExpiry(createdAt: Date, expiresAt: Date, now: number) {
  const next = Math.min(createdAt.getTime() + absoluteLifetimeMs, now + sessionLifetimeMs)
  if (expiresAt.getTime() <= now || next <= expiresAt.getTime()) return null
  return new Date(next)
}
