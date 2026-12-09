import { PrismaClient } from '@prisma/client'
import { Secret } from 'otpauth'
import { digest, open, seal, token } from '../../common/secrets'
import { buildMailEnvelope, escapeHtml } from './mail'

// Run on the operator host only. Supply a previously enrolled random Base32
// TOTP secret via the secret manager (for provision/rotate), or use
// ADMIN_MFA_ACTION=bootstrap to issue a one-time email-verified invitation
// for the first Super Admin without storing default passwords or MFA secrets.
export async function provisionAdmin(env: NodeJS.ProcessEnv = process.env) {
  const url = new URL(env.MIGRATION_DATABASE_URL ?? '')
  const action = env.ADMIN_MFA_ACTION ?? 'provision'
  const email = env.ADMIN_EMAIL?.trim().toLowerCase()
  if (!['nthawi_migrate', 'worksure_migrate'].includes(url.username) || !email || !['provision', 'rotate', 'bootstrap'].includes(action)) {
    throw Error()
  }

  const db = new PrismaClient({ datasourceUrl: url.href })
  try {
    if (action === 'bootstrap') {
      const adminOrigin = env.ADMIN_ORIGIN?.trim()
      if (!adminOrigin) throw Error('ADMIN_ORIGIN is required to bootstrap the first Super Admin.')
      const origin = new URL(adminOrigin)
      if (origin.origin !== adminOrigin || !['https:', 'http:'].includes(origin.protocol)) throw Error('Invalid ADMIN_ORIGIN.')
      const fullName = env.ADMIN_FULL_NAME?.trim() || 'Platform Super Admin'
      if (fullName.length < 2 || fullName.length > 120) throw Error('Invalid ADMIN_FULL_NAME.')

      await db.$transaction(async tx => {
        const activeAdmins = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM platform_admins WHERE status = 'ACTIVE' FOR UPDATE`
        if (activeAdmins.length > 0) {
          throw Error('Bootstrap is disabled because an active platform administrator already exists.')
        }
        await tx.$executeRaw`
          UPDATE platform_admin_invitations
          SET status='revoked', revoked_at=clock_timestamp()
          WHERE kind='bootstrap' AND status='pending' AND accepted_at IS NULL AND revoked_at IS NULL`

        const raw = token()
        const [{ now, expiresAt }] = await tx.$queryRaw<{ now: Date; expiresAt: Date }[]>`
          SELECT clock_timestamp() AS now, clock_timestamp() + interval '24 hours' AS "expiresAt"`
        const invite = await tx.platformAdminInvitation.create({
          data: {
            email,
            fullName,
            invitedBy: null,
            tokenHash: digest(raw),
            kind: 'bootstrap',
            status: 'pending',
            expiresAt,
            createdAt: now,
          },
        })
        const activationUrl = `${origin.origin}/admin/activate?token=${raw}`
        const subject = 'Complete your Nthawi Platform Super Admin setup'
        const text = [
          `Hello ${fullName},`,
          '',
          'You have been provisioned to activate the initial Nthawi Platform Super Admin account.',
          'Open the dedicated administrator link below to verify your email, set a password, and enrol your authenticator:',
          '',
          activationUrl,
          '',
          'This single-use link expires in 24 hours.',
        ].join('\n')
        const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f7f8;font-family:Arial,sans-serif;color:#1b2b34">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:8px;padding:28px">
          <tr><td><h1 style="font-size:20px;margin:0 0 16px">Nthawi Platform Super Admin Setup</h1>
          <p style="font-size:16px;line-height:1.5">Hello ${escapeHtml(fullName)},</p>
          <p style="font-size:16px;line-height:1.5">Open the link below on the dedicated administrator console to verify email ownership, establish your password, and enrol mandatory authenticator MFA.</p>
          <p style="margin:24px 0;text-align:center"><a href="${escapeHtml(activationUrl)}" style="background:#0b6b5e;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">Complete administrator setup</a></p>
          <p style="font-size:14px;line-height:1.5;color:#4b5b64">This single-use link expires in 24 hours.</p>
          <p style="font-size:12px;color:#6b7b84;word-break:break-all">${escapeHtml(activationUrl)}</p>
          </td></tr></table></td></tr></table></body></html>`
        await tx.authMail.create({
          data: {
            ciphertext: buildMailEnvelope({
              to: email,
              subject,
              text,
              html,
              headers: { 'X-Auto-Response-Suppress': 'All, OOF, AutoReply', 'X-Disable-Tracking': '1' },
            }),
            kind: 'platform_admin_invite',
            invitationId: invite.id,
            idempotencyKey: `platform-admin-invite:${invite.id}`,
            status: 'queued',
            attempts: 0,
          },
        })
        await tx.platformAuthAudit.create({
          data: { action: 'bootstrap_invited', metadata: { invitationId: invite.id } },
        })
      })
      return
    }

    const secret = env.ADMIN_TOTP_SECRET ?? ''
    if (!/^[A-Z2-7]{32,64}$/.test(secret)) throw Error()
    await db.$transaction(async tx => {
      // Use the same user lock as login so an old-secret login cannot commit after rotation.
      const [user] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM users WHERE email=${email} AND status='ACTIVE' AND email_verified_at IS NOT NULL FOR UPDATE`
      if (!user) throw Error()
      const purpose = `mfa:${user.id}`
      const encryptedSecret = seal(secret, purpose)
      if (action === 'rotate') {
        const admin = await tx.platformAdmin.findFirstOrThrow({ where: { userId: user.id, status: 'ACTIVE' } })
        if (!admin.encryptedSecret) throw Error('Administrator has no enrolled secret.')
        if (Secret.fromBase32(open(admin.encryptedSecret, purpose)).base32 === Secret.fromBase32(secret).base32) {
          throw Error('Rotation requires a fresh TOTP secret.')
        }
        await tx.platformAdmin.update({ where: { id: admin.id }, data: { encryptedSecret, lastCounter: -1n } })
      } else {
        await tx.platformAdmin.upsert({
          where: { userId: user.id },
          create: { userId: user.id, encryptedSecret, status: 'ACTIVE', activatedAt: new Date() },
          update: { encryptedSecret, status: 'ACTIVE', lastCounter: -1n, activatedAt: new Date(), revokedAt: null },
        })
      }
      await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } })
      await tx.platformAuthAudit.create({
        data: { userId: user.id, actorUserId: user.id, targetUserId: user.id, action },
      })
    })
  } finally {
    await db.$disconnect()
  }
}

if (require.main === module) {
  provisionAdmin().catch(() => {
    console.error('Administrator MFA operation failed. Verify operator configuration and account eligibility.')
    process.exitCode = 1
  })
}
