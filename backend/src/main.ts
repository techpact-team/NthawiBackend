import 'reflect-metadata'
import { existsSync } from 'node:fs'
import { environment } from './config/environment'
import { createApp, log } from './http'

async function start() {
  if (process.env.NODE_ENV !== 'production' && existsSync('.env')) process.loadEnvFile('.env')
  const config = environment()
  const app = await createApp()
  await app.listen(config.port, '0.0.0.0')
}
start().catch(() => {
  log.fatal('API startup failed. Check environment, database role and migration status.')
  process.exit(1)
})
