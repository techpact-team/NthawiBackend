export function environment(env: NodeJS.ProcessEnv = process.env) {
  const production = env.NODE_ENV === 'production'
  let origin: URL
  let database: URL
  try {
    origin = new URL(env.APP_ORIGIN ?? '')
    database = new URL(env.DATABASE_URL ?? '')
  } catch {
    throw new Error('Set APP_ORIGIN and DATABASE_URL before starting the API.')
  }
  if (origin.origin !== env.APP_ORIGIN || !['http:', 'https:'].includes(origin.protocol) ||
      (production && origin.protocol !== 'https:')) {
    throw new Error('APP_ORIGIN must be a single origin; production requires HTTPS.')
  }
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || !['nthawi_app', 'worksure_app'].includes(database.username)) {
    throw new Error('DATABASE_URL must identify the restricted runtime role.')
  }
  const port = Number(env.PORT ?? 3001)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid API port.')
  const adminOrigin = env.ADMIN_ORIGIN || undefined
  if (adminOrigin) {
    const admin = new URL(adminOrigin)
    if (adminOrigin === origin.origin || admin.origin !== adminOrigin || !['https:', 'http:'].includes(admin.protocol) ||
        (production && admin.protocol !== 'https:')) throw Error('ADMIN_ORIGIN must be a distinct trusted origin.')
  }
  return { origin: origin.origin, adminOrigin, port, production }
}
