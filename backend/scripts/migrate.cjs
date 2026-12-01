/* eslint-disable @typescript-eslint/no-require-imports */
const { existsSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
if (existsSync('.env')) process.loadEnvFile('.env')
const url = new URL(process.env.MIGRATION_DATABASE_URL || 'file:///missing')
if (!['nthawi_migrate', 'worksure_migrate'].includes(url.username) || !['postgresql:', 'postgres:'].includes(url.protocol)) {
  throw Error('Set MIGRATION_DATABASE_URL for the migration login.')
}
const cli = require('node:path').join(require.resolve('prisma/package.json'), '..', 'build', 'index.js')
const result = spawnSync(process.execPath, [cli, 'migrate', 'deploy'], {
  stdio: 'inherit', env: { ...process.env, DATABASE_URL: url.href },
})
process.exit(result.status ?? 1)
