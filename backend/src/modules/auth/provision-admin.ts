import { PrismaClient } from '@prisma/client'
import { seal } from '../../common/secrets'

// Run on the operator host only. Supply a previously enrolled random Base32
// TOTP secret via the secret manager, never argv, terminal output or source.
async function provision() {
  const url = new URL(process.env.MIGRATION_DATABASE_URL ?? '')
  const secret = process.env.ADMIN_TOTP_SECRET ?? ''
  if (!['nthawi_migrate', 'worksure_migrate'].includes(url.username) || !/^[A-Z2-7]{32,64}$/.test(secret)) throw Error()
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase()
  if (!email) throw Error()
  const db = new PrismaClient({ datasourceUrl: url.href })
  try {
    await db.$transaction(async tx => {
      const user = await tx.user.findFirstOrThrow({ where: { email, status: 'ACTIVE', emailVerifiedAt: { not: null } } })
      await tx.$queryRaw`SELECT id FROM users WHERE id=${user.id}::uuid FOR UPDATE`
      await tx.platformAdmin.create({ data: { userId: user.id, encryptedSecret: seal(secret, `mfa:${user.id}`) } })
      await tx.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } })
    })
  } finally { await db.$disconnect() }
}
provision().catch(() => { console.error('Administrator provisioning failed. Verify operator configuration and account eligibility.'); process.exitCode = 1 })
