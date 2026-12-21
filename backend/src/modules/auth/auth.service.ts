import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as argon from 'argon2'
import { TOTP } from 'otpauth'
import { Database } from '../../database/database.module'
import { digest, open, token } from '../../common/secrets'
import { AdminResetPasswordInput, ConsumeToken, LoginInput, RegisterInput } from './dto'
import { AuthMail, escapeHtml } from './mail'
import { Tenants } from '../../database/tenant'
import { renewalExpiry, sessionLifetimeMs } from './session-cookie'
import { ApiError } from '../../common/api-error'

export const hashPassword = (value: string) => argon.hash(value, { type: argon.argon2id, memoryCost: 19456, timeCost: 3, parallelism: 1 })
export const safeUser = { id: true, fullName: true, email: true, phone: true } as const
export interface Identity { userId: string; sessionId: string; platformAdmin: boolean }

@Injectable()
export class AuthService {
  private dummyHash = hashPassword(token())
  constructor(private db: Database, private mail: AuthMail, private tenants: Tenants) {}

  private async issue(tx: Prisma.TransactionClient, user: { id: string; email: string; fullName?: string }, purpose: 'ACTIVATE' | 'RESET' | 'PLATFORM_RESET') {
    const raw = token()
    const [{ now, expiresAt }] = await tx.$queryRaw<{ now: Date; expiresAt: Date }[]>`
      SELECT clock_timestamp() AS now, clock_timestamp() + interval '30 minutes' AS "expiresAt"`
    const created = await tx.authToken.create({
      data: { userId: user.id, purpose, tokenHash: digest(raw), expiresAt, createdAt: now },
    })
    const origin = purpose === 'PLATFORM_RESET' ? (process.env.ADMIN_ORIGIN ?? process.env.APP_ORIGIN) : process.env.APP_ORIGIN
    const path = purpose === 'ACTIVATE' ? `/activate?token=${raw}` : purpose === 'RESET' ? `/reset-password?token=${raw}` : `/admin/reset-password?token=${raw}`
    const url = `${origin}${path}`
    const subject = purpose === 'ACTIVATE'
      ? 'Activate your nthawi account'
      : purpose === 'RESET'
        ? 'Reset your nthawi password'
        : 'Reset your Nthawi Platform Admin password'
    const actionLabel = purpose === 'ACTIVATE' ? 'Activate account' : 'Reset password'
    const greeting = user.fullName ? `Hello ${user.fullName},` : 'Hello,'
    const text = [
      greeting,
      '',
      `${subject}:`,
      url,
      '',
      'This single-use link expires in 30 minutes.',
      purpose === 'PLATFORM_RESET' ? 'Authenticator verification (TOTP) is still required to complete password recovery.' : '',
      'If you did not request this, you can safely ignore this email.',
    ].filter(Boolean).join('\n')
    const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f7f8;font-family:Arial,sans-serif;color:#1b2b34">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:8px;padding:28px">
      <tr><td><h1 style="font-size:20px;margin:0 0 16px">${escapeHtml(subject)}</h1>
      <p style="font-size:16px;line-height:1.5">${escapeHtml(greeting)}</p>
      <p style="margin:24px 0;text-align:center"><a href="${escapeHtml(url)}" style="background:#0b6b5e;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">${escapeHtml(actionLabel)}</a></p>
      <p style="font-size:14px;line-height:1.5;color:#4b5b64">This single-use link expires in 30 minutes.</p>
      ${purpose === 'PLATFORM_RESET' ? '<p style="font-size:14px;line-height:1.5;color:#4b5b64">Your authenticator TOTP code is required to complete password recovery.</p>' : ''}
      <p style="font-size:12px;color:#6b7b84;word-break:break-all">${escapeHtml(url)}</p>
      </td></tr></table></td></tr></table></body></html>`

    await this.mail.enqueueMessage(tx, {
      to: user.email,
      subject,
      text,
      html,
      headers: { 'X-Auto-Response-Suppress': 'All, OOF, AutoReply', 'X-Disable-Tracking': '1' },
    }, { kind: 'auth', idempotencyKey: `auth-token:${created.id}` })
  }

  async register(input: RegisterInput) {
    const passwordHash = await hashPassword(input.password)
    await this.db.$transaction(async tx => {
      const inserted = await tx.user.createMany({ data: { email: input.email, fullName: input.fullName, passwordHash }, skipDuplicates: true })
      const [user] = await tx.$queryRaw<{ id: string; email: string; fullName: string; status: string }[]>`
        SELECT id, email, full_name AS "fullName", status FROM users WHERE email=${input.email} FOR UPDATE`
      if (!user) throw new Error('User missing after registration upsert.')
      if (inserted.count && input.organisationName) await this.tenants.provision(tx, user.id, user.email, input.organisationName)
      // Never send activation emails to already verified/active or inactive accounts.
      if (inserted.count || user.status === 'PENDING') await this.issue(tx, user, 'ACTIVATE')
    })
  }

  async recover(email: string) {
    await this.db.$transaction(async tx => {
      const [user] = await tx.$queryRaw<{ id: string; email: string; fullName: string }[]>`
        SELECT id, email, full_name AS "fullName" FROM users WHERE email=${email} AND status='ACTIVE' FOR UPDATE`
      if (user) await this.issue(tx, user, 'RESET')
    })
  }

  async recoverPlatform(email: string) {
    await this.db.$transaction(async tx => {
      const [user] = await tx.$queryRaw<{ id: string; email: string; fullName: string }[]>`
        SELECT u.id, u.email, u.full_name AS "fullName"
        FROM users u
        JOIN platform_admins pa ON pa.user_id = u.id
        WHERE u.email = ${email} AND u.status = 'ACTIVE' AND u.email_verified_at IS NOT NULL AND pa.status = 'ACTIVE'
        FOR UPDATE OF u`
      if (user) {
        await this.issue(tx, user, 'PLATFORM_RESET')
        await tx.platformAuthAudit.create({
          data: { userId: user.id, actorUserId: user.id, targetUserId: user.id, action: 'recovery_requested' },
        })
      }
    })
  }

  async consume(input: ConsumeToken, purpose: 'ACTIVATE' | 'RESET') {
    const [key] = await this.db.$queryRaw<{ id: string; userId: string }[]>`
      SELECT id, user_id AS "userId"
      FROM auth_tokens
      WHERE token_hash = ${digest(input.token)} AND purpose = ${purpose}
        AND consumed_at IS NULL AND expires_at > clock_timestamp()`
    if (!key) throw new BadRequestException()
    // Hash only for a live token, outside the transaction. Recheck eligibility under the user lock.
    const passwordHash = await hashPassword(input.password)
    await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${key.userId}::uuid FOR UPDATE`
      const used = await tx.$executeRaw`
        UPDATE auth_tokens SET consumed_at = clock_timestamp()
        WHERE id = ${key.id}::uuid AND consumed_at IS NULL AND expires_at > clock_timestamp()`
      if (!used) throw new BadRequestException()
      const activated = purpose === 'ACTIVATE'
      const changed = await tx.user.updateMany({
        where: { id: key.userId, status: activated ? 'PENDING' : 'ACTIVE' },
        data: { passwordHash, ...(activated && { status: 'ACTIVE', emailVerifiedAt: new Date() }) },
      })
      if (!changed.count) throw new BadRequestException()
      await tx.authToken.updateMany({ where: { userId: key.userId, consumedAt: null }, data: { consumedAt: new Date() } })
      await tx.session.updateMany({ where: { userId: key.userId, revokedAt: null }, data: { revokedAt: new Date() } })
    })
  }

  async resetPlatform(input: AdminResetPasswordInput) {
    const [key] = await this.db.$queryRaw<{ id: string; userId: string }[]>`
      SELECT id, user_id AS "userId"
      FROM auth_tokens
      WHERE token_hash = ${digest(input.token)} AND purpose = 'PLATFORM_RESET'
        AND consumed_at IS NULL AND expires_at > clock_timestamp()`
    if (!key) throw new BadRequestException()
    const passwordHash = await hashPassword(input.password)
    await this.db.$transaction(async tx => {
      const [user] = await tx.$queryRaw<{ id: string; status: string; emailVerifiedAt: Date | null }[]>`
        SELECT id, status, email_verified_at AS "emailVerifiedAt"
        FROM users WHERE id=${key.userId}::uuid FOR UPDATE`
      const admin = await tx.platformAdmin.findUnique({ where: { userId: key.userId } })
      if (!user || user.status !== 'ACTIVE' || !user.emailVerifiedAt || admin?.status !== 'ACTIVE' || !admin.encryptedSecret) {
        throw new UnauthorizedException()
      }
      const otp = new TOTP({ secret: open(admin.encryptedSecret, `mfa:${user.id}`) })
      const time = Date.now()
      const delta = otp.validate({ token: input.otp, timestamp: time, window: 1 })
      if (delta === null) {
        await tx.platformAuthAudit.create({
          data: { userId: user.id, actorUserId: user.id, targetUserId: user.id, action: 'recovery_mfa_denied' },
        })
        throw new UnauthorizedException()
      }
      const counter = BigInt(Math.floor(time / 30_000) + delta)
      if (counter <= admin.lastCounter) throw new UnauthorizedException()

      const used = await tx.$executeRaw`
        UPDATE auth_tokens SET consumed_at = clock_timestamp()
        WHERE id = ${key.id}::uuid AND consumed_at IS NULL AND expires_at > clock_timestamp()`
      if (!used) throw new BadRequestException()

      await tx.platformAdmin.update({ where: { id: admin.id }, data: { lastCounter: counter } })
      await tx.user.update({ where: { id: user.id }, data: { passwordHash } })
      await tx.authToken.updateMany({ where: { userId: user.id, consumedAt: null }, data: { consumedAt: new Date() } })
      await tx.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date() } })
      await tx.platformAuthAudit.create({
        data: { userId: user.id, actorUserId: user.id, targetUserId: user.id, action: 'password_reset' },
      })
    })
  }

  async login(input: LoginInput, audience: 'ordinary' | 'platform' = 'ordinary') {
    const candidate = await this.db.user.findUnique({ where: { email: input.email } })
    const valid = await argon.verify(candidate?.passwordHash ?? await this.dummyHash, input.password)
    if (!valid || candidate?.status !== 'ACTIVE') throw new UnauthorizedException()
    const raw = token()
    const identity = await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${candidate.id}::uuid FOR UPDATE`
      const user = await tx.user.findUniqueOrThrow({ where: { id: candidate.id }, include: { platformAdmin: audience === 'platform' } })
      if (user.passwordHash !== candidate.passwordHash || user.status !== 'ACTIVE') throw new UnauthorizedException()
      const admin = user.platformAdmin
      const mfaVerified = audience === 'platform'
      if (mfaVerified) {
        if (admin?.status !== 'ACTIVE' || !admin.encryptedSecret || !user.emailVerifiedAt) throw new UnauthorizedException()
        const otp = new TOTP({ secret: open(admin.encryptedSecret, `mfa:${user.id}`) })
        const time = Date.now()
        const delta = otp.validate({ token: input.otp ?? '', timestamp: time, window: 1 })
        if (delta === null) throw new UnauthorizedException()
        const counter = BigInt(Math.floor(time / 30_000) + delta)
        if (counter <= admin.lastCounter) throw new UnauthorizedException()
        await tx.platformAdmin.updateMany({ where: { id: admin.id }, data: { lastCounter: counter } })
      }
      const session = await tx.session.create({
        data: {
          userId: user.id, tokenHash: digest(raw), expiresAt: new Date(Date.now() + sessionLifetimeMs), audience, mfaVerified,
        },
      })
      if (mfaVerified) {
        await tx.platformAuthAudit.create({
          data: { action: 'login', userId: user.id, actorUserId: user.id, targetUserId: user.id },
        })
      }
      await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
      return { userId: user.id, sessionId: session.id, platformAdmin: mfaVerified }
    })
    return { raw, identity }
  }

  async authenticate(raw: string, audience: 'ordinary' | 'platform' = 'ordinary'): Promise<Identity> {
    const session = await this.db.session.findUnique({
      where: { tokenHash: digest(raw) },
      select: {
        id: true, userId: true, revokedAt: true, expiresAt: true, lastActivityAt: true, mfaVerified: true, audience: true,
        user: { select: { status: true, platformAdmin: { select: { status: true } } } },
      },
    })
    if (!session || session.audience !== audience || session.revokedAt || session.user.status !== 'ACTIVE') throw new UnauthorizedException()
    if (session.expiresAt <= new Date()) throw new ApiError('SESSION_EXPIRED')
    if (audience === 'platform' && (!session.mfaVerified || session.user.platformAdmin?.status !== 'ACTIVE')) throw new UnauthorizedException()
    if (Date.now() - session.lastActivityAt.getTime() > 300_000) {
      await this.db.session.updateMany({ where: { id: session.id, lastActivityAt: session.lastActivityAt, revokedAt: null }, data: { lastActivityAt: new Date() } })
    }
    return { sessionId: session.id, userId: session.userId, platformAdmin: audience === 'platform' }
  }

  async renew(actor: Identity) {
    const session = await this.db.session.findUniqueOrThrow({
      where: { id: actor.sessionId }, select: { createdAt: true, expiresAt: true },
    })
    const now = Date.now()
    if (session.expiresAt.getTime() <= now) throw new ApiError('SESSION_EXPIRED')
    const expiresAt = renewalExpiry(session.createdAt, session.expiresAt, now)
    if (!expiresAt) return null
    // A concurrent logout, password reset or newer extension always wins.
    const updated = await this.db.session.updateMany({
      where: { id: actor.sessionId, userId: actor.userId, audience: 'ordinary', revokedAt: null,
        user: { status: 'ACTIVE' }, expiresAt: { gt: new Date(now), lt: expiresAt } },
      data: { expiresAt },
    })
    return updated.count ? expiresAt : null
  }

  async describe(identity: Identity) {
    const user = await this.db.user.findUniqueOrThrow({ where: { id: identity.userId }, select: safeUser })
    return { user, platformAdmin: identity.platformAdmin, memberships: await this.tenants.list(identity.userId) }
  }

  async logout(identity: Identity) {
    await this.db.$transaction(async tx => {
      await tx.session.updateMany({ where: { id: identity.sessionId }, data: { revokedAt: new Date() } })
      if (identity.platformAdmin) {
        await tx.platformAuthAudit.create({
          data: { action: 'logout', userId: identity.userId, actorUserId: identity.userId, targetUserId: identity.userId },
        })
      }
    })
  }

  async deactivate(identity: Identity, password: string) {
    await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${identity.userId}::uuid FOR UPDATE`
      const user = await tx.user.findUniqueOrThrow({ where: { id: identity.userId }, include: { platformAdmin: true } })
      if (!await argon.verify(user.passwordHash, password)) throw new UnauthorizedException()
      if (user.platformAdmin?.status === 'ACTIVE') {
        const activeAdmins = await tx.$queryRaw<{ id: string }[]>`
          SELECT pa.id FROM platform_admins pa JOIN users u ON u.id = pa.user_id
          WHERE pa.status = 'ACTIVE' AND u.status = 'ACTIVE' ORDER BY pa.id FOR UPDATE`
        if (activeAdmins.length <= 1) throw new ApiError('LAST_ADMIN_PROTECTED')
        await tx.platformAdmin.update({
          where: { id: user.platformAdmin.id },
          data: { status: 'REVOKED', revokedAt: new Date() },
        })
        await tx.platformAuthAudit.create({
          data: { userId: user.id, actorUserId: user.id, targetUserId: user.id, action: 'admin_self_deactivated' },
        })
      }
      // Retire workplace credentials only when the last active owner leaves.
      await tx.$queryRaw`SELECT set_config('app.user_id',${user.id},true),set_config('app.organisation_id','',true)`
      const owned = await tx.membership.findMany({ where: { userId: user.id, role: 'OWNER', status: 'ACTIVE' },
        select: { organisationId: true }, orderBy: { organisationId: 'asc' } })
      for (const { organisationId } of owned) {
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
        await tx.$queryRaw`SELECT id FROM organisations WHERE id=${organisationId}::uuid FOR UPDATE`
        const another = await tx.membership.findFirst({ where: { organisationId, role: 'OWNER', status: 'ACTIVE',
          userId: { not: user.id }, user: { status: 'ACTIVE' } } })
        if (!another) {
          await tx.workplaceCredential.updateMany({ where: { organisationId, status: 'ACTIVE' },
            data: { status: 'REVOKED', revokedAt: new Date(), pinCiphertext: null } })
        }
      }
      await tx.user.update({ where: { id: user.id }, data: { status: 'INACTIVE' } })
      await tx.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } })
    })
  }
}
