import { PrismaClient } from '@prisma/client'
import { Secret } from 'otpauth'
import { open, seal } from '../../common/secrets'

// Run on the operator host only. Supply a previously enrolled random Base32
// TOTP secret via the secret manager, never argv, terminal output or source.
export async function provisionAdmin(env: NodeJS.ProcessEnv = process.env) {
  const url = new URL(env.MIGRATION_DATABASE_URL ?? '')
  const secret = env.ADMIN_TOTP_SECRET ?? ''
  if (!['nthawi_migrate', 'worksure_migrate'].includes(url.username) || !/^[A-Z2-7]{32,64}$/.test(secret)) throw Error()
  const email = env.ADMIN_EMAIL?.trim().toLowerCase()
  const action = env.ADMIN_MFA_ACTION ?? 'provision'
  if (!email || !['provision', 'rotate'].includes(action)) throw Error()
  const db = new PrismaClient({ datasourceUrl: url.href })
  try {
    await db.$transaction(async tx => {
      // Use the same user lock as login so an old-secret login cannot commit after rotation.
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE email=${email} AND status='ACTIVE' AND email_verified_at IS NOT NULL FOR UPDATE`
      if (!user) throw Error()
      const purpose = `mfa:${user.id}`
      const encryptedSecret = seal(secret, purpose)
      if (action === 'rotate') {
        const admin = await tx.platformAdmin.findFirstOrThrow({ where: { userId: user.id, status: 'ACTIVE' } })
        if (Secret.fromBase32(open(admin.encryptedSecret, purpose)).base32 === Secret.fromBase32(secret).base32) {
          throw Error('Rotation requires a fresh TOTP secret.')
        }
        await tx.platformAdmin.update({ where: { id: admin.id }, data: { encryptedSecret, lastCounter: -1n } })
      } else {
        await tx.platformAdmin.create({ data: { userId: user.id, encryptedSecret } })
      }
      await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } })
      await tx.platformAuthAudit.createMany({data:{userId:user.id,action}})
    })
  } finally { await db.$disconnect() }
}
if (require.main === module) provisionAdmin().catch(() => {
  console.error('Administrator MFA operation failed. Verify operator configuration and account eligibility.')
  process.exitCode = 1
})
