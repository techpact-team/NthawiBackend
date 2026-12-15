// Shared startup and request-time configuration.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function pilotConfig(env: NodeJS.ProcessEnv = process.env) {
  const enabled = env.AI_ENABLED === 'true'
  if (env.AI_ENABLED && !['true','false'].includes(env.AI_ENABLED)) throw new Error('AI_ENABLED must be true or false.')
  const selection = (env.AI_PILOT_USER_IDS ?? '').trim()
  const allUsers = selection === '*'
  const users = allUsers ? [] : selection.split(',').map(s=>s.trim().toLowerCase()).filter(Boolean)
  if (enabled && (!env.GROQ_API_KEY?.trim() || (!allUsers && (!users.length || users.some(s=>!uuid.test(s)))))) {
    throw new Error('AI requires a Groq key and either a pilot user UUID allowlist or a standalone * for all signed-in users.')
  }
  return { enabled, users, allUsers }
}
