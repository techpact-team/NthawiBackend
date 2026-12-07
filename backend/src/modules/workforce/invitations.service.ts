import { ConflictException, Injectable } from '@nestjs/common'
import { Employee } from '@prisma/client'
import * as argon from 'argon2'
import { Database } from '../../database/database.module'
import { audit, Tx, Workspace } from '../../database/tenant'
import { digest, token } from '../../common/secrets'
import { ApiError } from '../../common/api-error'
import { AuthMail, escapeHtml } from '../auth/mail'
import { hashPassword } from '../auth/auth.service'

/** Shareable and emailed invitations use the same documented validity period. */
export const INVITATION_VALIDITY_HOURS = 48

interface InvitationLookup {
  id: string
  employeeId: string
  email: string
  role: string
  expiresAt: Date
  acceptedAt: Date | null
  revokedAt: Date | null
  employeeStatus: string
  employeeEmail: string
  fullName: string
  organisationName: string
  attendanceSecurity: string
  organisationStatus: string
  attendanceSetupPending: boolean
  serverNow: Date
}

@Injectable()
export class Invitations {
  constructor(private db: Database, private mail: AuthMail) {}

  async issue(tx: Tx, e: Employee, shared = false) {
    if (e.status !== 'invited' || e.membershipId) throw new ConflictException()
    await tx.invitation.updateMany({ where: { organisationId: e.organisationId, employeeId: e.id, acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() } })
    const raw = `${e.organisationId}.${shared ? 'S' : 'M'}${token()}`
    // Expiry is derived from the database clock, the same clock that enforces it.
    const [{ expiresAt }] = await tx.$queryRaw<{ expiresAt: Date }[]>`
      SELECT clock_timestamp()+make_interval(hours=>${INVITATION_VALIDITY_HOURS}::int) AS "expiresAt"`
    const org = await tx.organisation.findUniqueOrThrow({ where: { id: e.organisationId }, select: { name: true } })
    const invitation = await tx.invitation.create({ data: {
      organisationId: e.organisationId, employeeId: e.id, email: e.email, role: e.role,
      tokenHash: digest(raw), expiresAt, lastSentAt: new Date(), deliveryStatus: shared ? 'not_sent' : 'queued',
    } })
    const path = `/invitation?token=${raw}`
    if (!shared) {
      const url = `${process.env.APP_ORIGIN}${path}`
      const subject = `You are invited to join ${org.name} on Nthawi`
      const text = [
        `Hello ${e.fullName},`,
        '',
        `${org.name} has invited you to join their Nthawi workplace as ${e.role}.`,
        'Activate your account to complete your profile and see your schedule.',
        '',
        `Activate account: ${url}`,
        '',
        `This invitation is valid for ${INVITATION_VALIDITY_HOURS} hours from the time it was sent.`,
        'If you did not expect this invitation, you can ignore this message.',
        'If the link has expired or does not work, ask your employer to send a new invitation.',
      ].join('\n')
      const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f5f7f8;font-family:Arial,sans-serif;color:#1b2b34">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#fff;border-radius:8px;padding:28px">
        <tr><td><h1 style="font-size:20px;margin:0 0 16px">Join ${escapeHtml(org.name)} on Nthawi</h1>
        <p style="font-size:16px;line-height:1.5">Hello ${escapeHtml(e.fullName)},</p>
        <p style="font-size:16px;line-height:1.5">${escapeHtml(org.name)} has invited you to join their Nthawi workplace as ${escapeHtml(e.role)}. Activate your account to complete your profile and see your schedule.</p>
        <p style="margin:28px 0;text-align:center"><a href="${escapeHtml(url)}" style="background:#0b6b5e;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:bold">Activate account</a></p>
        <p style="font-size:14px;line-height:1.5;color:#4b5b64">This invitation is valid for ${INVITATION_VALIDITY_HOURS} hours from the time it was sent. If you did not expect it, you can ignore this message.</p>
        <p style="font-size:14px;line-height:1.5;color:#4b5b64">If the link has expired or does not work, ask your employer to send a new invitation.</p>
        <p style="font-size:12px;color:#6b7b84;word-break:break-all">${escapeHtml(url)}</p>
        </td></tr></table></td></tr></table></body></html>`
      await this.mail.enqueueMessage(tx, {
        to: e.email, subject, text, html,
        headers: {
          'X-Auto-Response-Suppress': 'All, OOF, AutoReply',
          'X-Disable-Tracking': '1',
        },
      }, {
        kind: 'invitation', organisationId: e.organisationId, invitationId: invitation.id,
        idempotencyKey: `invitation:${invitation.id}`,
      })
    }
    await tx.outboxEvent.create({ data: { organisationId: e.organisationId, kind: 'employee.invited', resourceId: invitation.id } })
    return shared ? { activationLink: `${process.env.APP_ORIGIN}${path}` } : undefined
  }

  private async lookup(tx: Tx, organisationId: string, raw: string): Promise<InvitationLookup | undefined> {
    const [row] = await tx.$queryRaw<InvitationLookup[]>`
      SELECT i.id, i.employee_id AS "employeeId", i.email, i.role, i.expires_at AS "expiresAt", i.accepted_at AS "acceptedAt",
        i.revoked_at AS "revokedAt", e.status AS "employeeStatus", e.email AS "employeeEmail",
        e.full_name AS "fullName", o.name AS "organisationName", o.attendance_security AS "attendanceSecurity",
        o.status AS "organisationStatus", clock_timestamp() AS "serverNow",
        EXISTS (SELECT FROM device_registrations g WHERE g.organisation_id=i.organisation_id AND g.employee_id=i.employee_id
          AND g.cancelled_at IS NULL AND g.consumed_at IS NULL AND g.expires_at>clock_timestamp()) AS "attendanceSetupPending"
      FROM invitations i JOIN employees e ON e.organisation_id=i.organisation_id AND e.id=i.employee_id
      JOIN organisations o ON o.id=i.organisation_id
      WHERE i.organisation_id=${organisationId}::uuid AND i.token_hash=${digest(raw)}`
    return row
  }

  private assertLive(invite: InvitationLookup | undefined) {
    if (!invite) throw new ApiError('INVITATION_INVALID')
    if (invite.acceptedAt) throw new ApiError('INVITATION_ALREADY_USED')
    if (invite.revokedAt) throw new ApiError('INVITATION_REVOKED')
    if (invite.expiresAt.getTime() <= invite.serverNow.getTime()) throw new ApiError('INVITATION_EXPIRED')
    if (invite.employeeStatus !== 'invited' || invite.employeeEmail !== invite.email ||
      invite.organisationStatus !== 'ACTIVE') throw new ApiError('INVITATION_INVALID')
  }

  async redeem(raw: string, password?: string) {
    const [organisationId, nonce] = raw.split('.')
    if (!/^[0-9a-f-]{36}$/.test(organisationId ?? '') || !/^[MS][\w-]{43}$/.test(nonce ?? '')) throw new ApiError('INVITATION_INVALID')
    return this.db.$transaction(async tx => {
      // The tenant prefix only routes the lookup under RLS. The full secret
      // digest, lifecycle and employee binding authorise this single invitation.
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
      const invite = await this.lookup(tx, organisationId, raw)
      this.assertLive(invite)
      const row = invite!
      if (!password) {
        return { email: row.email, fullName: row.fullName, organisationName: row.organisationName, role: row.role,
          organisationId, attendanceSecurity: row.attendanceSecurity, attendanceSetupPending: row.attendanceSetupPending,
          expiresAt: row.expiresAt, validityHours: INVITATION_VALIDITY_HOURS, status: 'pending' }
      }
      const employeeId = row.employeeId
      await tx.$queryRaw`SELECT id FROM employees WHERE id=${employeeId}::uuid FOR UPDATE`
      const [claimed] = await tx.$queryRaw<{ id: string }[]>`
        UPDATE invitations SET accepted_at=clock_timestamp()
        WHERE id=${row.id}::uuid AND organisation_id=${organisationId}::uuid
          AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>clock_timestamp()
        RETURNING id`
      if (!claimed) throw new ApiError('INVITATION_INVALID')
      let user = await tx.user.findUnique({ where: { email: row.email } })
      if (user) {
        if (user.status !== 'ACTIVE' || !await argon.verify(user.passwordHash, password)) throw new ApiError('INVITATION_INVALID')
      } else {
        // Owner-shared links cannot establish ownership of a global email identity.
        if (nonce.startsWith('S')) throw new ApiError('INVITATION_INVALID')
        user = await tx.user.create({ data: { email: row.email, fullName: row.fullName,
          passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() } })
      }
      const existing = await tx.membership.findUnique({ where: { organisationId_userId: { organisationId, userId: user.id } } })
      if (existing && (existing.status !== 'ACTIVE' || existing.role !== 'OWNER')) throw new ConflictException()
      const member = existing ?? await tx.membership.create({ data: { organisationId, userId: user.id, role: row.role.toUpperCase() } })
      const linked = await tx.employee.updateMany({ where: { id: employeeId, organisationId, status: 'invited', membershipId: null },
        data: { status: 'active', membershipId: member.id } })
      if (!linked.count) throw new ConflictException()
      if (member.role === 'SUPERVISOR') {
        const primary = await tx.employeeWorkplace.findFirst({ where: { organisationId, employeeId, isPrimary: true, effectiveTo: null } })
        if (primary) await tx.supervisorWorkplace.create({ data: { organisationId, membershipId: member.id, workplaceId: primary.workplaceId } })
      }
      await audit(tx, { organisationId, userId: user.id }, 'employee.activated', employeeId)
      await tx.outboxEvent.create({ data: { organisationId, kind: 'employee.activated', resourceId: row.id, recipientId: member.id } })
    })
  }

  /** Owner-facing authoritative invitation and delivery state. */
  async status(tx: Tx, c: Workspace, employeeId: string) {
    const [invitation] = await tx.invitation.findMany({ where: { organisationId: c.organisationId, employeeId },
      orderBy: { createdAt: 'desc' }, take: 1 })
    if (!invitation) return { status: 'not_invited', expiresAt: null, validityHours: INVITATION_VALIDITY_HOURS,
      lastSendingAttemptAt: null, deliveryStatus: 'not_sent', providerAccepted: false, confirmedDelivery: false,
      failureReason: null, resendPermitted: false }
    const [{ serverNow }] = await tx.$queryRaw<{ serverNow: Date }[]>`SELECT clock_timestamp() AS "serverNow"`
    const status = invitation.acceptedAt ? 'accepted' : invitation.revokedAt ? 'revoked'
      : invitation.expiresAt.getTime() <= serverNow.getTime() ? 'expired' : 'pending'
    const mail = await tx.authMail.findFirst({ where: { organisationId: c.organisationId, invitationId: invitation.id },
      orderBy: { availableAt: 'desc' }, select: { status: true, attempts: true, providerMessageId: true,
        lastError: true, sentAt: true, acceptedAt: true } })
    return {
      status,
      expiresAt: invitation.expiresAt,
      validityHours: INVITATION_VALIDITY_HOURS,
      lastSendingAttemptAt: mail?.sentAt ?? invitation.lastSentAt,
      deliveryStatus: mail?.status ?? invitation.deliveryStatus,
      attempts: mail?.attempts ?? 0,
      providerAccepted: mail?.status === 'accepted',
      // SMTP acceptance is not recipient delivery. No provider webhook is configured.
      confirmedDelivery: false,
      failureReason: mail?.lastError ?? invitation.lastFailureReason,
      resendPermitted: c.role === 'OWNER' && status !== 'accepted',
    }
  }
}
