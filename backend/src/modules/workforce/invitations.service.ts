import { ConflictException, Injectable } from '@nestjs/common'
import { Employee } from '@prisma/client'
import * as argon from 'argon2'
import { Database } from '../../database/database.module'
import { audit, Tx, Workspace } from '../../database/tenant'
import { digest, token } from '../../common/secrets'
import { ApiError } from '../../common/api-error'
import { AuthMail, escapeHtml } from '../auth/mail'
import { hashPassword } from '../auth/auth.service'
import { generateShifts } from '../schedules/shifts'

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
  expired: boolean
  employeeStatus: string
  employeeMembershipId: string | null
  employeeEmail: string
  employeeRole: string
  fullName: string
  organisationName: string
  attendanceSecurity: string
  organisationStatus: string
  attendanceSetupPending: boolean
}

@Injectable()
export class Invitations {
  constructor(private db: Database, private mail: AuthMail) {}

  async issue(tx: Tx, e: Employee, shared = false) {
    if (e.status !== 'invited' || e.membershipId || !e.email) throw new ApiError('EMPLOYEE_NOT_INVITABLE')
    // Email issuance/resend replaces outstanding invitations.
    // Shared-link generation preserves existing valid invitations.
    if (!shared) {
      const revoked = await tx.$queryRaw<{ id: string }[]>`
        UPDATE invitations SET revoked_at=clock_timestamp()
        WHERE organisation_id=${e.organisationId}::uuid AND employee_id=${e.id}::uuid
          AND accepted_at IS NULL AND revoked_at IS NULL
        RETURNING id`
      if (revoked.length) {
        const inviteIds = revoked.map(r => r.id)
        await tx.$executeRaw`
          UPDATE auth_mail
          SET status='permanent_failure', last_error='INVITATION_REVOKED', sent_at=COALESCE(sent_at, clock_timestamp())
          WHERE organisation_id=${e.organisationId}::uuid AND invitation_id=ANY(${inviteIds}::uuid[])
            AND status IN ('queued','temporary_failure')`
      }
    }
    const raw = `${e.organisationId}.${shared ? 'S' : 'M'}${token()}`
    // Issuance time and 48-hour expiry are derived from the PostgreSQL clock.
    const [{ now, expiresAt }] = await tx.$queryRaw<{ now: Date; expiresAt: Date }[]>`
      SELECT clock_timestamp() AS now,
        clock_timestamp()+make_interval(hours=>${INVITATION_VALIDITY_HOURS}::int) AS "expiresAt"`
    const org = await tx.organisation.findUniqueOrThrow({ where: { id: e.organisationId }, select: { name: true } })
    const invitation = await tx.invitation.create({ data: {
      organisationId: e.organisationId, employeeId: e.id, email: e.email, role: e.role,
      tokenHash: digest(raw), createdAt: now, expiresAt, lastSentAt: shared ? null : now,
      deliveryStatus: shared ? 'not_sent' : 'queued',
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
        i.revoked_at AS "revokedAt", i.expires_at <= clock_timestamp() AS expired,
        e.status AS "employeeStatus", e.membership_id AS "employeeMembershipId",
        e.email AS "employeeEmail", e.role AS "employeeRole",
        e.full_name AS "fullName", o.name AS "organisationName", o.attendance_security AS "attendanceSecurity",
        o.status AS "organisationStatus",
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
    if (invite.expired) throw new ApiError('INVITATION_EXPIRED')
    if (
      invite.employeeStatus !== 'invited' ||
      invite.employeeMembershipId !== null ||
      invite.employeeEmail !== invite.email ||
      invite.employeeRole !== invite.role ||
      invite.organisationStatus !== 'ACTIVE'
    ) {
      throw new ApiError('INVITATION_INVALID')
    }
  }


  async redeem(raw: string, password?: string) {
    const [organisationId, nonce] = raw.split('.')

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(organisationId ?? '') ||
      !/^[MS][\w-]{43}$/.test(nonce ?? '')
    ) {
      throw new ApiError('INVITATION_INVALID')
    }

    return this.db.$transaction(async tx => {
      // Establish tenant scope under RLS.
      await tx.$queryRaw`
        SELECT set_config(
          'app.organisation_id',
          ${organisationId},
          true
        )
      `

      const invite = await this.lookup(
        tx,
        organisationId,
        raw
      )

      this.assertLive(invite)

      // Previewing the invitation does not consume it.
      if (password === undefined) {
        const row = invite!

        return {
          email: row.email,
          fullName: row.fullName,
          organisationName: row.organisationName,
          role: row.role,
          organisationId,
          attendanceSecurity: row.attendanceSecurity,
          attendanceSetupPending: row.attendanceSetupPending,
          expiresAt: row.expiresAt,
          validityHours: INVITATION_VALIDITY_HOURS,
          status: 'pending'
        }
      }

      const employeeId = invite!.employeeId

      // Serialise concurrent activation requests.
      await tx.$queryRaw`
        SELECT id
        FROM employees
        WHERE id=${employeeId}::uuid
          AND organisation_id=${organisationId}::uuid
        FOR UPDATE
      `

      // IMPORTANT: Reload invitation state after acquiring
      // the employee lock. The initial lookup may now be stale.
      const refreshed = await this.lookup(
        tx,
        organisationId,
        raw
      )

      // Returns the correct lifecycle error if another
      // request accepted, revoked or expired the invitation.
      this.assertLive(refreshed)

      const row = refreshed!

      // Atomically claim the invitation using the database clock.
      const [claimed] = await tx.$queryRaw<{ id: string }[]>`
        UPDATE invitations
        SET accepted_at=clock_timestamp()
        WHERE id=${row.id}::uuid
          AND organisation_id=${organisationId}::uuid
          AND accepted_at IS NULL
          AND revoked_at IS NULL
          AND expires_at>clock_timestamp()
        RETURNING id
      `

      if (!claimed) {
        // Reclassify a failed claim using authoritative state.
        const latest = await this.lookup(
          tx,
          organisationId,
          raw
        )

        this.assertLive(latest)

        throw new ApiError('INVITATION_INVALID')
      }

      const [existingUser] = await tx.$queryRaw<{ id: string; status: string; passwordHash: string }[]>`
        SELECT id, status, password_hash AS "passwordHash"
        FROM users
        WHERE email=${row.email}
        FOR UPDATE`

      let userId: string
      if (existingUser) {
        if (existingUser.status === 'ACTIVE') {
          if (!await argon.verify(existingUser.passwordHash, password)) {
            throw new ApiError('INVITATION_INVALID')
          }
        } else if (existingUser.status === 'PENDING' && nonce.startsWith('M')) {
          await tx.user.update({
            where: { id: existingUser.id },
            data: { passwordHash: await hashPassword(password), status: 'ACTIVE', emailVerifiedAt: new Date() },
          })
          await tx.authToken.updateMany({
            where: { userId: existingUser.id, purpose: 'ACTIVATE', consumedAt: null },
            data: { consumedAt: new Date() },
          })
        } else {
          throw new ApiError('INVITATION_INVALID')
        }
        userId = existingUser.id
      } else {
        // Shared links cannot establish ownership
        // of a new global email identity.
        if (nonce.startsWith('S')) {
          throw new ApiError('INVITATION_INVALID')
        }

        const created = await tx.user.create({
          data: {
            email: row.email,
            fullName: row.fullName,
            passwordHash: await hashPassword(password),
            status: 'ACTIVE',
            emailVerifiedAt: new Date()
          }
        })
        userId = created.id
      }

      const existing = await tx.membership.findUnique({
        where: {
          organisationId_userId: {
            organisationId,
            userId
          }
        }
      })

      let member = existing
      if (existing) {
        if (existing.status === 'ACTIVE') {
          if (existing.role !== 'OWNER') throw new ConflictException()
        } else {
          const boundEmployee = await tx.employee.findFirst({
            where: { organisationId, membershipId: existing.id, status: { not: 'removed' } },
            select: { id: true },
          })
          if (boundEmployee) throw new ConflictException()
          member = await tx.membership.update({
            where: { id: existing.id },
            data: { status: 'ACTIVE', role: row.role.toUpperCase(), manageAttendanceCredentials: false },
          })
        }
      } else {
        member = await tx.membership.create({
          data: {
            organisationId,
            userId,
            role: row.role.toUpperCase()
          }
        })
      }

      const linked = await tx.employee.updateMany({
        where: {
          id: employeeId,
          organisationId,
          status: 'invited',
          membershipId: null
        },
        data: {
          status: 'active',
          membershipId: member!.id
        }
      })

      if (!linked.count) {
        throw new ConflictException()
      }

      // Revoke any alternative outstanding invitations inside the same activation transaction.
      await tx.$executeRaw`
        UPDATE invitations
        SET revoked_at=clock_timestamp()
        WHERE organisation_id=${organisationId}::uuid
          AND employee_id=${employeeId}::uuid
          AND id<>${row.id}::uuid
          AND accepted_at IS NULL
          AND revoked_at IS NULL`

      if (member!.role === 'SUPERVISOR') {
        const primary = await tx.employeeWorkplace.findFirst({
          where: {
            organisationId,
            employeeId,
            isPrimary: true,
            effectiveTo: null
          }
        })

        if (primary) {
          await tx.supervisorWorkplace.createMany({
            skipDuplicates: true,
            data: [{
              organisationId,
              membershipId: member!.id,
              workplaceId: primary.workplaceId
            }]
          })
        }
      }

      await generateShifts(tx, organisationId, employeeId)

      await audit(
        tx,
        {
          organisationId,
          userId
        },
        'employee.activated',
        employeeId
      )

      await tx.outboxEvent.create({
        data: {
          organisationId,
          kind: 'employee.activated',
          resourceId: row.id,
          recipientId: member!.id
        }
      })
    }, {
      isolationLevel: 'ReadCommitted'
    })
  }


  /** Owner-facing authoritative invitation and delivery state. */
  async status(tx: Tx, c: Workspace, employeeId: string) {
    const empty = (resendPermitted = false) => ({
      status: 'not_invited',
      expiresAt: null,
      validityHours: INVITATION_VALIDITY_HOURS,
      lastSendingAttemptAt: null,
      deliveryStatus: 'not_sent',
      attempts: 0,
      providerAccepted: false,
      confirmedDelivery: false,
      failureReason: null,
      resendPermitted,
    })

    const employee = await tx.employee.findFirst({
      where: { organisationId: c.organisationId, id: employeeId, status: { not: 'removed' } },
      select: { id: true, status: true, membershipId: true },
    })
    if (!employee) return empty(false)

    const invitations = await tx.invitation.findMany({
      where: { organisationId: c.organisationId, employeeId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    if (!invitations.length) {
      return empty(c.role === 'OWNER' && employee.status === 'invited' && !employee.membershipId)
    }

    const [{ serverNow }] = await tx.$queryRaw<{ serverNow: Date }[]>`SELECT clock_timestamp() AS "serverNow"`
    const accepted = invitations.find(i => i.acceptedAt !== null)
    const live = invitations.filter(
      i => !i.acceptedAt && !i.revokedAt && i.expiresAt.getTime() > serverNow.getTime(),
    )

    let status: 'pending' | 'accepted' | 'revoked' | 'expired'
    let expiresAt: Date
    if (accepted || employee.membershipId) {
      status = 'accepted'
      expiresAt = (accepted ?? invitations[0]).expiresAt
    } else if (employee.status === 'invited' && live.length > 0) {
      status = 'pending'
      expiresAt = live[0].expiresAt
    } else {
      const latest = invitations[0]
      status = latest.revokedAt ? 'revoked' : latest.expiresAt.getTime() <= serverNow.getTime() ? 'expired' : 'revoked'
      expiresAt = latest.expiresAt
    }

    // Shared activation links never conceal the delivery status of an emailed invitation.
    const emailed = invitations.find(i => i.deliveryStatus !== 'not_sent')
    const mail = emailed
      ? await tx.authMail.findFirst({
          where: { organisationId: c.organisationId, invitationId: emailed.id },
          orderBy: { availableAt: 'desc' },
          select: { status: true, attempts: true, providerMessageId: true, lastError: true, sentAt: true, acceptedAt: true },
        })
      : null

    const deliveryStatus = mail?.status ?? emailed?.deliveryStatus ?? 'not_sent'
    return {
      status,
      expiresAt,
      validityHours: INVITATION_VALIDITY_HOURS,
      lastSendingAttemptAt: mail?.sentAt ?? emailed?.lastSentAt ?? null,
      deliveryStatus,
      attempts: mail?.attempts ?? 0,
      providerAccepted: deliveryStatus === 'accepted',
      // SMTP acceptance is not recipient delivery. No provider webhook is configured.
      confirmedDelivery: false,
      failureReason: mail?.lastError ?? emailed?.lastFailureReason ?? null,
      resendPermitted: c.role === 'OWNER' && employee.status === 'invited' && !employee.membershipId && status !== 'accepted',
    }
  }
}
