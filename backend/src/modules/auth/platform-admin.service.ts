import { ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common'
import * as argon from 'argon2'
import { Secret, TOTP } from 'otpauth'
import { ApiError } from '../../common/api-error'
import { digest, open, seal, token } from '../../common/secrets'
import { Database } from '../../database/database.module'
import { hashPassword, Identity } from './auth.service'
import { AdminActivateInput, AdminEnrolInput, AdminInviteInput } from './dto'
import { AuthMail, escapeHtml } from './mail'

export const ADMIN_INVITATION_VALIDITY_HOURS = 48

interface AdminInviteRow {
  id: string
  email: string
  fullName: string
  invitedBy: string | null
  kind: string
  status: string
  expiresAt: Date
  acceptedAt: Date | null
  revokedAt: Date | null
  expired: boolean
  userId: string | null
  encryptedPendingSecret: string | null
  emailVerifiedAt: Date | null
}

@Injectable()
export class PlatformAdminService {
  constructor(private db: Database, private mail: AuthMail) {}

  private adminOrigin() {
    const origin = process.env.ADMIN_ORIGIN?.trim()
    if (!origin) throw new ForbiddenException()
    return origin
  }

  private async enqueueInviteEmail(
    tx: Parameters<AuthMail['enqueueMessage']>[0],
    invite: { id: string; email: string; fullName: string },
    rawToken: string,
    validityHours: number,
  ) {
    const url = `${this.adminOrigin()}/admin/activate?token=${rawToken}`
    const subject = 'You are invited as an Nthawi Platform Super Admin'
    const text = [
      `Hello ${invite.fullName},`,
      '',
      'You have been invited to become an Nthawi Platform Super Admin.',
      'Open the administrator console link below to verify your email, set your password, and enrol authenticator MFA:',
      '',
      url,
      '',
      `This invitation is valid for ${validityHours} hours and can only be used once.`,
      'If you did not expect this invitation, ignore this email.',
    ].join('\n')
    const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f7f8;font-family:Arial,sans-serif;color:#1b2b34">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:8px;padding:28px">
      <tr><td><h1 style="font-size:20px;margin:0 0 16px">Nthawi Platform Super Admin Invitation</h1>
      <p style="font-size:16px;line-height:1.5">Hello ${escapeHtml(invite.fullName)},</p>
      <p style="font-size:16px;line-height:1.5">You have been invited to become an Nthawi Platform Super Admin. Open the administrator link below to verify email ownership, set a strong password, and enrol mandatory authenticator MFA.</p>
      <p style="margin:24px 0;text-align:center"><a href="${escapeHtml(url)}" style="background:#0b6b5e;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">Accept administrator invitation</a></p>
      <p style="font-size:14px;line-height:1.5;color:#4b5b64">This single-use link expires in ${validityHours} hours.</p>
      <p style="font-size:12px;color:#6b7b84;word-break:break-all">${escapeHtml(url)}</p>
      </td></tr></table></td></tr></table></body></html>`

    await this.mail.enqueueMessage(tx, {
      to: invite.email,
      subject,
      text,
      html,
      headers: { 'X-Auto-Response-Suppress': 'All, OOF, AutoReply', 'X-Disable-Tracking': '1' },
    }, {
      kind: 'platform_admin_invite',
      invitationId: invite.id,
      idempotencyKey: `platform-admin-invite:${invite.id}`,
    })
  }

  private assertInviteLive(invite: AdminInviteRow | undefined) {
    if (!invite) throw new ApiError('PLATFORM_INVITATION_INVALID')
    if (invite.acceptedAt || invite.status === 'accepted') throw new ApiError('PLATFORM_INVITATION_ALREADY_USED')
    if (invite.revokedAt || invite.status === 'revoked') throw new ApiError('PLATFORM_INVITATION_REVOKED')
    if (invite.expired || invite.status === 'expired') throw new ApiError('PLATFORM_INVITATION_EXPIRED')
    if (invite.status !== 'pending') throw new ApiError('PLATFORM_INVITATION_INVALID')
  }

  private async lookupInvite(tx: Parameters<AuthMail['enqueueMessage']>[0], rawToken: string, lock = false) {
    const [row] = lock
      ? await tx.$queryRaw<AdminInviteRow[]>`
          SELECT id, email, full_name AS "fullName", invited_by AS "invitedBy", kind, status,
            expires_at AS "expiresAt", accepted_at AS "acceptedAt", revoked_at AS "revokedAt",
            expires_at <= clock_timestamp() AS expired, user_id AS "userId",
            encrypted_pending_secret AS "encryptedPendingSecret", email_verified_at AS "emailVerifiedAt"
          FROM platform_admin_invitations
          WHERE token_hash = ${digest(rawToken)}
          FOR UPDATE`
      : await tx.$queryRaw<AdminInviteRow[]>`
          SELECT id, email, full_name AS "fullName", invited_by AS "invitedBy", kind, status,
            expires_at AS "expiresAt", accepted_at AS "acceptedAt", revoked_at AS "revokedAt",
            expires_at <= clock_timestamp() AS expired, user_id AS "userId",
            encrypted_pending_secret AS "encryptedPendingSecret", email_verified_at AS "emailVerifiedAt"
          FROM platform_admin_invitations
          WHERE token_hash = ${digest(rawToken)}`
    return row
  }

  async inviteAdmin(actor: Identity, input: AdminInviteInput) {
    if (!actor.platformAdmin) throw new ForbiddenException()
    return this.db.$transaction(async tx => {
      const actorAdmin = await tx.platformAdmin.findUnique({ where: { userId: actor.userId } })
      if (actorAdmin?.status !== 'ACTIVE') throw new ForbiddenException()

      const existingUser = await tx.user.findUnique({
        where: { email: input.email },
        include: { platformAdmin: true },
      })
      if (existingUser?.platformAdmin?.status === 'ACTIVE') {
        throw new ApiError('PLATFORM_ADMIN_EXISTS')
      }

      const revoked = await tx.$queryRaw<{ id: string }[]>`
        UPDATE platform_admin_invitations
        SET status='revoked', revoked_at=clock_timestamp(), encrypted_pending_secret=NULL
        WHERE email=${input.email} AND status='pending' AND accepted_at IS NULL AND revoked_at IS NULL
        RETURNING id`
      if (revoked.length) {
        const ids = revoked.map(r => r.id)
        await tx.$executeRaw`
          UPDATE auth_mail
          SET status='permanent_failure', last_error='PLATFORM_INVITATION_REVOKED', sent_at=COALESCE(sent_at, clock_timestamp())
          WHERE kind='platform_admin_invite' AND invitation_id=ANY(${ids}::uuid[]) AND status IN ('queued','temporary_failure')`
      }

      const raw = token()
      const [{ now, expiresAt }] = await tx.$queryRaw<{ now: Date; expiresAt: Date }[]>`
        SELECT clock_timestamp() AS now,
          clock_timestamp() + make_interval(hours => ${ADMIN_INVITATION_VALIDITY_HOURS}::int) AS "expiresAt"`
      const invite = await tx.platformAdminInvitation.create({
        data: {
          email: input.email,
          fullName: input.fullName,
          invitedBy: actor.userId,
          tokenHash: digest(raw),
          kind: 'invite',
          status: 'pending',
          expiresAt,
          createdAt: now,
        },
      })
      await this.enqueueInviteEmail(tx, invite, raw, ADMIN_INVITATION_VALIDITY_HOURS)
      await tx.platformAuthAudit.create({
        data: {
          userId: actor.userId,
          actorUserId: actor.userId,
          targetUserId: existingUser?.id ?? null,
          action: 'admin_invited',
          metadata: { invitationId: invite.id },
        },
      })
      return {
        id: invite.id,
        email: invite.email,
        fullName: invite.fullName,
        kind: invite.kind,
        status: invite.status,
        expiresAt: invite.expiresAt,
        acceptedAt: invite.acceptedAt,
        revokedAt: invite.revokedAt,
        emailVerifiedAt: invite.emailVerifiedAt,
        createdAt: invite.createdAt,
      }
    })
  }

  async resendInvitation(actor: Identity, id: string) {
    if (!actor.platformAdmin) throw new ForbiddenException()
    return this.db.$transaction(async tx => {
      const [existing] = await tx.$queryRaw<AdminInviteRow[]>`
        SELECT id, email, full_name AS "fullName", invited_by AS "invitedBy", kind, status,
          expires_at AS "expiresAt", accepted_at AS "acceptedAt", revoked_at AS "revokedAt",
          expires_at <= clock_timestamp() AS expired, user_id AS "userId",
          encrypted_pending_secret AS "encryptedPendingSecret", email_verified_at AS "emailVerifiedAt"
        FROM platform_admin_invitations WHERE id=${id}::uuid FOR UPDATE`
      if (!existing) throw new NotFoundException()
      if (existing.acceptedAt || existing.status === 'accepted') throw new ConflictException()

      await tx.$executeRaw`
        UPDATE platform_admin_invitations
        SET status='revoked', revoked_at=clock_timestamp(), encrypted_pending_secret=NULL
        WHERE id=${id}::uuid`
      await tx.$executeRaw`
        UPDATE auth_mail
        SET status='permanent_failure', last_error='PLATFORM_INVITATION_REVOKED', sent_at=COALESCE(sent_at, clock_timestamp())
        WHERE kind='platform_admin_invite' AND invitation_id=${id}::uuid AND status IN ('queued','temporary_failure')`

      const existingUser = await tx.user.findUnique({ where: { email: existing.email }, include: { platformAdmin: true } })
      if (existingUser?.platformAdmin?.status === 'ACTIVE') throw new ApiError('PLATFORM_ADMIN_EXISTS')

      const raw = token()
      const [{ now, expiresAt }] = await tx.$queryRaw<{ now: Date; expiresAt: Date }[]>`
        SELECT clock_timestamp() AS now,
          clock_timestamp() + make_interval(hours => ${ADMIN_INVITATION_VALIDITY_HOURS}::int) AS "expiresAt"`
      const replacement = await tx.platformAdminInvitation.create({
        data: {
          email: existing.email,
          fullName: existing.fullName,
          invitedBy: actor.userId,
          tokenHash: digest(raw),
          kind: existing.kind,
          status: 'pending',
          expiresAt,
          createdAt: now,
        },
      })
      await this.enqueueInviteEmail(tx, replacement, raw, ADMIN_INVITATION_VALIDITY_HOURS)
      await tx.platformAuthAudit.create({
        data: {
          userId: actor.userId,
          actorUserId: actor.userId,
          targetUserId: existingUser?.id ?? null,
          action: 'admin_invitation_resent',
          metadata: { replacedInvitationId: id, invitationId: replacement.id },
        },
      })
      return {
        id: replacement.id,
        email: replacement.email,
        fullName: replacement.fullName,
        kind: replacement.kind,
        status: replacement.status,
        expiresAt: replacement.expiresAt,
        acceptedAt: replacement.acceptedAt,
        revokedAt: replacement.revokedAt,
        emailVerifiedAt: replacement.emailVerifiedAt,
        createdAt: replacement.createdAt,
      }
    })
  }

  async revokeInvitation(actor: Identity, id: string) {
    if (!actor.platformAdmin) throw new ForbiddenException()
    await this.db.$transaction(async tx => {
      const [existing] = await tx.$queryRaw<{ id: string; status: string; acceptedAt: Date | null }[]>`
        SELECT id, status, accepted_at AS "acceptedAt"
        FROM platform_admin_invitations WHERE id=${id}::uuid FOR UPDATE`
      if (!existing) throw new NotFoundException()
      if (existing.acceptedAt || existing.status === 'accepted') throw new ConflictException()

      await tx.$executeRaw`
        UPDATE platform_admin_invitations
        SET status='revoked', revoked_at=COALESCE(revoked_at, clock_timestamp()), encrypted_pending_secret=NULL
        WHERE id=${id}::uuid`
      await tx.$executeRaw`
        UPDATE auth_mail
        SET status='permanent_failure', last_error='PLATFORM_INVITATION_REVOKED', sent_at=COALESCE(sent_at, clock_timestamp())
        WHERE kind='platform_admin_invite' AND invitation_id=${id}::uuid AND status IN ('queued','temporary_failure')`
      await tx.platformAuthAudit.create({
        data: {
          userId: actor.userId,
          actorUserId: actor.userId,
          action: 'admin_invitation_revoked',
          metadata: { invitationId: id },
        },
      })
    })
  }

  async previewInvitation(rawToken: string) {
    const invite = await this.lookupInvite(this.db, rawToken, false)
    this.assertInviteLive(invite)
    const row = invite!
    const existingUser = await this.db.user.findUnique({ where: { email: row.email }, select: { id: true, status: true } })
    return {
      email: row.email,
      fullName: row.fullName,
      kind: row.kind,
      status: row.status,
      expiresAt: row.expiresAt,
      emailVerified: row.emailVerifiedAt !== null,
      hasExistingAccount: existingUser?.status === 'ACTIVE',
      mfaEnrolmentStarted: row.encryptedPendingSecret !== null,
    }
  }

  async enrolInvitation(input: AdminEnrolInput) {
    const existingInvite = await this.lookupInvite(this.db, input.token, false)
    this.assertInviteLive(existingInvite)
    const passwordHash = await hashPassword(input.password)

    return this.db.$transaction(async tx => {
      const invite = await this.lookupInvite(tx, input.token, true)
      this.assertInviteLive(invite)
      const row = invite!

      const [existingUser] = await tx.$queryRaw<{ id: string; status: string; passwordHash: string }[]>`
        SELECT id, status, password_hash AS "passwordHash"
        FROM users WHERE email=${row.email} FOR UPDATE`

      let userId: string
      if (existingUser) {
        if (existingUser.status === 'ACTIVE') {
          if (!await argon.verify(existingUser.passwordHash, input.password)) {
            throw new UnauthorizedException()
          }
          await tx.$executeRaw`UPDATE users SET email_verified_at=COALESCE(email_verified_at, clock_timestamp()) WHERE id=${existingUser.id}::uuid`
        } else if (existingUser.status === 'PENDING') {
          await tx.$executeRaw`
            UPDATE users
            SET password_hash=${passwordHash}, full_name=${row.fullName}, status='ACTIVE', email_verified_at=clock_timestamp()
            WHERE id=${existingUser.id}::uuid`
          await tx.authToken.updateMany({
            where: { userId: existingUser.id, purpose: 'ACTIVATE', consumedAt: null },
            data: { consumedAt: new Date() },
          })
        } else {
          throw new ApiError('PLATFORM_INVITATION_INVALID')
        }
        userId = existingUser.id
      } else {
        const created = await tx.user.create({
          data: {
            email: row.email,
            fullName: row.fullName,
            passwordHash,
            status: 'ACTIVE',
            emailVerifiedAt: new Date(),
          },
        })
        userId = created.id
      }

      const existingAdmin = await tx.platformAdmin.findUnique({ where: { userId } })
      if (existingAdmin?.status === 'ACTIVE') throw new ApiError('PLATFORM_ADMIN_EXISTS')

      const secret = new Secret({ size: 20 })
      const totp = new TOTP({
        issuer: 'Nthawi Admin',
        label: row.email,
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret,
      })

      await tx.platformAdmin.upsert({
        where: { userId },
        create: {
          userId,
          status: 'PENDING_ENROLMENT',
          encryptedSecret: null,
          invitedBy: row.invitedBy,
        },
        update: {
          status: 'PENDING_ENROLMENT',
          invitedBy: row.invitedBy,
        },
      })

      await tx.platformAdminInvitation.update({
        where: { id: row.id },
        data: {
          userId,
          encryptedPendingSecret: seal(secret.base32, `admin-invite:${row.id}`),
          emailVerifiedAt: row.emailVerifiedAt ?? new Date(),
        },
      })

      await tx.platformAuthAudit.create({
        data: {
          userId,
          actorUserId: row.invitedBy ?? userId,
          targetUserId: userId,
          action: 'admin_enrolment_started',
          metadata: { invitationId: row.id },
        },
      })

      return {
        secret: secret.base32,
        otpauthUri: totp.toString(),
        issuer: 'Nthawi Admin',
        accountName: row.email,
        expiresAt: row.expiresAt,
      }
    })
  }

  async activateInvitation(input: AdminActivateInput) {
    return this.db.$transaction(async tx => {
      const invite = await this.lookupInvite(tx, input.token, true)
      this.assertInviteLive(invite)
      const row = invite!
      if (!row.userId || !row.encryptedPendingSecret || !row.emailVerifiedAt) {
        throw new ApiError('PLATFORM_INVITATION_INVALID')
      }

      const [user] = await tx.$queryRaw<{ id: string; email: string; fullName: string; status: string; emailVerifiedAt: Date | null }[]>`
        SELECT id, email, full_name AS "fullName", status, email_verified_at AS "emailVerifiedAt"
        FROM users WHERE id=${row.userId}::uuid FOR UPDATE`
      if (!user || user.status !== 'ACTIVE' || !user.emailVerifiedAt) {
        throw new ApiError('PLATFORM_INVITATION_INVALID')
      }

      const base32Secret = open(row.encryptedPendingSecret, `admin-invite:${row.id}`)
      const otp = new TOTP({ secret: base32Secret })
      const time = Date.now()
      const delta = otp.validate({ token: input.otp, timestamp: time, window: 1 })
      if (delta === null) {
        await tx.platformAuthAudit.create({
          data: {
            userId: user.id,
            actorUserId: user.id,
            targetUserId: user.id,
            action: 'admin_activation_mfa_denied',
            metadata: { invitationId: row.id },
          },
        })
        throw new UnauthorizedException()
      }
      const counter = BigInt(Math.floor(time / 30_000) + delta)

      const claimed = await tx.$executeRaw`
        UPDATE platform_admin_invitations
        SET status='accepted', accepted_at=clock_timestamp(), encrypted_pending_secret=NULL
        WHERE id=${row.id}::uuid AND status='pending' AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()`
      if (!claimed) throw new ApiError('PLATFORM_INVITATION_INVALID')

      const encryptedSecret = seal(base32Secret, `mfa:${user.id}`)
      const admin = await tx.platformAdmin.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          status: 'ACTIVE',
          encryptedSecret,
          lastCounter: counter,
          invitedBy: row.invitedBy,
          activatedAt: new Date(),
        },
        update: {
          status: 'ACTIVE',
          encryptedSecret,
          lastCounter: counter,
          activatedAt: new Date(),
          revokedAt: null,
        },
      })

      await tx.$executeRaw`
        UPDATE platform_admin_invitations
        SET status='revoked', revoked_at=clock_timestamp(), encrypted_pending_secret=NULL
        WHERE email=${row.email} AND id<>${row.id}::uuid AND status='pending' AND accepted_at IS NULL AND revoked_at IS NULL`

      await tx.platformAuthAudit.create({
        data: {
          userId: user.id,
          actorUserId: row.invitedBy ?? user.id,
          targetUserId: user.id,
          action: 'admin_activated',
          metadata: { invitationId: row.id, kind: row.kind },
        },
      })

      return {
        id: admin.id,
        userId: user.id,
        email: user.email,
        fullName: user.fullName,
        status: admin.status,
        activatedAt: admin.activatedAt,
      }
    })
  }

  async listAdmins() {
    const rows = await this.db.platformAdmin.findMany({
      orderBy: { createdAt: 'asc' },
      include: { user: { select: { email: true, fullName: true, lastLoginAt: true, status: true } } },
    })
    return rows.map(r => ({
      id: r.id,
      userId: r.userId,
      email: r.user.email,
      fullName: r.user.fullName,
      userStatus: r.user.status,
      status: r.status,
      mfaEnrolled: r.encryptedSecret !== null,
      createdAt: r.createdAt,
      activatedAt: r.activatedAt,
      revokedAt: r.revokedAt,
      lastLoginAt: r.user.lastLoginAt,
    }))
  }

  async listInvitations() {
    const rows = await this.db.platformAdminInvitation.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        email: true,
        fullName: true,
        kind: true,
        status: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        emailVerifiedAt: true,
        createdAt: true,
      },
    })
    return rows
  }

  async updateAdminStatus(actor: Identity, adminId: string, status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED') {
    if (!actor.platformAdmin) throw new ForbiddenException()
    return this.db.$transaction(async tx => {
      const activeRows = await tx.$queryRaw<{ id: string; userId: string }[]>`
        SELECT pa.id, pa.user_id AS "userId"
        FROM platform_admins pa JOIN users u ON u.id = pa.user_id
        WHERE pa.status = 'ACTIVE' AND u.status = 'ACTIVE'
        ORDER BY pa.id FOR UPDATE`

      const target = await tx.platformAdmin.findUnique({
        where: { id: adminId },
        include: { user: { select: { id: true, email: true, fullName: true, status: true, lastLoginAt: true } } },
      })
      if (!target) throw new NotFoundException()
      if (target.userId === actor.userId && status !== 'ACTIVE') throw new ForbiddenException()

      if (status !== 'ACTIVE' && target.status === 'ACTIVE') {
        const remainingOperational = activeRows.filter(r => r.id !== target.id)
        if (remainingOperational.length === 0) throw new ApiError('LAST_ADMIN_PROTECTED')
      }

      if (status === 'ACTIVE') {
        if (!target.encryptedSecret || target.user.status !== 'ACTIVE') {
          throw new ConflictException()
        }
      }

      const updated = await tx.platformAdmin.update({
        where: { id: target.id },
        data: {
          status,
          ...(status === 'ACTIVE' && { activatedAt: target.activatedAt ?? new Date(), revokedAt: null }),
          ...(status === 'REVOKED' && { revokedAt: new Date() }),
        },
      })

      if (status !== 'ACTIVE') {
        await tx.session.updateMany({
          where: { userId: target.userId, audience: 'platform', revokedAt: null },
          data: { revokedAt: new Date() },
        })
      }

      await tx.platformAuthAudit.create({
        data: {
          userId: actor.userId,
          actorUserId: actor.userId,
          targetUserId: target.userId,
          action: `admin_status_${status.toLowerCase()}`,
          metadata: { adminId: target.id, previousStatus: target.status, status },
        },
      })

      return {
        id: updated.id,
        userId: updated.userId,
        email: target.user.email,
        fullName: target.user.fullName,
        userStatus: target.user.status,
        status: updated.status,
        mfaEnrolled: updated.encryptedSecret !== null,
        createdAt: updated.createdAt,
        activatedAt: updated.activatedAt,
        revokedAt: updated.revokedAt,
        lastLoginAt: target.user.lastLoginAt,
      }
    })
  }

  async revokeAdminSessions(actor: Identity, adminId: string) {
    if (!actor.platformAdmin) throw new ForbiddenException()
    await this.db.$transaction(async tx => {
      const target = await tx.platformAdmin.findUnique({ where: { id: adminId }, select: { id: true, userId: true } })
      if (!target) throw new NotFoundException()
      await tx.session.updateMany({
        where: { userId: target.userId, audience: 'platform', revokedAt: null },
        data: { revokedAt: new Date() },
      })
      await tx.platformAuthAudit.create({
        data: {
          userId: actor.userId,
          actorUserId: actor.userId,
          targetUserId: target.userId,
          action: 'admin_sessions_revoked',
          metadata: { adminId: target.id },
        },
      })
    })
  }

  listAuditLogs() {
    return this.db.platformAuthAudit.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
  }
}
