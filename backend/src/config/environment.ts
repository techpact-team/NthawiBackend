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
  if (env.AI_ENABLED && !['true','false'].includes(env.AI_ENABLED)) throw new Error('AI_ENABLED must be true or false.')
  if (env.AI_ENABLED === 'true' && (!env.GROQ_API_KEY?.trim() || !env.AI_PILOT_USER_IDS?.trim() || env.AI_PILOT_USER_IDS.split(',').map(s=>s.trim()).some(s=>! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)))) throw new Error('AI requires a Groq key and a pilot user UUID allowlist.')
  return { origin: origin.origin, adminOrigin, port, production, employeeLimitEnforced: employeeLimitEnforced(env) }
}

// The free pilot suspends the plan's employee limit, so unset or empty means not
// enforced. Set EMPLOYEE_LIMIT_ENFORCED=true when commercial enforcement resumes.
// environment() validates the value at startup; request paths read it from here.
export function employeeLimitEnforced(env: NodeJS.ProcessEnv = process.env) {
  const value = env.EMPLOYEE_LIMIT_ENFORCED?.trim() ?? ''
  if (value === 'true') return true
  if (value === 'false' || value === '') return false
  throw new Error('EMPLOYEE_LIMIT_ENFORCED must be true or false.')
}
