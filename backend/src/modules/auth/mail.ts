import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Prisma } from '@prisma/client'
import nodemailer from 'nodemailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import { Database } from '../../database/database.module'
import { open, seal, secretKey } from '../../common/secrets'
import { log, runExclusiveJob } from '../../common/diagnostics'

export type MailKind = 'device_review' | 'auth' | 'invitation' | 'platform_admin_invite'
export type MailDeliveryStatus = 'queued' | 'sending' | 'temporary_failure' | 'permanent_failure' | 'exhausted' | 'accepted'

export interface MailMessage {
  to: string
  subject: string
  text: string
  html?: string
  headers?: Record<string, string>
}

export interface MailMeta {
  kind?: MailKind
  organisationId?: string
  invitationId?: string
  idempotencyKey?: string
}

interface MailJob {
  id: string
  kind: string
  ciphertext: string
  organisationId: string | null
  invitationId: string | null
  attempts: number
  sentAt: Date
}

interface MailMirror {
  invitationId: string
  organisationId: string
  status: MailDeliveryStatus
  providerMessageId: string | null
  reason: string | null
  sentAt: Date
}

const MAX_ATTEMPTS = 8
const PERMANENT_CODES = new Set(['EAUTH', 'EENVELOPE', 'EINVAL', 'EDNS', 'ENOTFOUND'])

/** Only transport codes and three-digit SMTP replies are recorded, never a message or address. */
function failureReason(error: unknown) {
  const e = error as { code?: string; response?: string; responseCode?: number; smtpCode?: number } | null
  const code = typeof e?.code === 'string' ? e.code.replace(/[^A-Z0-9_]/g, '').slice(0, 32) : ''
  const smtp = String(e?.responseCode ?? e?.smtpCode ?? e?.response ?? '').match(/\b([45]\d{2})\b/)?.[1] ?? ''
  return [code, smtp && `SMTP_${smtp}`].filter(Boolean).join(':') || 'SMTP_ERROR'
}

function isPermanent(error: unknown) {
  const e = error as { code?: string; response?: string; responseCode?: number; smtpCode?: number } | null
  const smtp = String(e?.responseCode ?? e?.smtpCode ?? e?.response ?? '').match(/\b([45]\d{2})\b/)?.[1]
  // A 4xx SMTP reply is a temporary deferral even when nodemailer labels the
  // thrown error EMESSAGE. Only a 5xx reply is a permanent provider rejection.
  if (smtp) return smtp.startsWith('5')
  return typeof e?.code === 'string' && PERMANENT_CODES.has(e.code)
}

export function buildMailEnvelope(message: MailMessage) {
  return seal(JSON.stringify(message), 'auth-mail')
}

@Injectable()
export class AuthMail implements OnModuleInit, OnModuleDestroy {
  private stopped = false
  private activeDelivery: Promise<void> | null = null
  private activeTransport: ReturnType<AuthMail['transport']> | null = null

  constructor(private db: Database) {}

  onModuleInit() {
    this.stopped = false
    secretKey()
    const url = new URL(process.env.SMTP_URL ?? '')
    if (!['smtp:', 'smtps:'].includes(url.protocol) || !process.env.MAIL_FROM) throw Error('Configure transactional email.')
    // Optional one-shot provider authentication probe for release smoke tests.
    // Never printed: the URL contains credentials.
    if (process.env.NTHAWI_MAIL_PROBE === '1') void this.verify().catch(() => undefined)
  }

  async onModuleDestroy() {
    this.stopped = true
    this.activeTransport?.close()
    if (this.activeDelivery) {
      await Promise.race([
        this.activeDelivery.catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, 1000)),
      ])
    }
  }

  /** Nodemailer needs transport options on the configuration object, not as message defaults. */
  private transport() {
    return nodemailer.createTransport({
      url: process.env.SMTP_URL!,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    } as SMTPTransport.Options & { url: string })
  }

  async verify() {
    const transport = this.transport()
    try {
      await transport.verify()
      log.info({ event: 'mail.smtp_verified', job: 'auth-mail' })
      return true
    } catch {
      log.warn({ event: 'mail.smtp_unavailable', job: 'auth-mail' })
      return false
    } finally {
      transport.close()
    }
  }

  async enqueueMessage(tx: Prisma.TransactionClient, message: MailMessage, meta: MailMeta = {}) {
    const key = meta.idempotencyKey
    const data = {
      ciphertext: buildMailEnvelope(message),
      kind: meta.kind ?? 'auth',
      organisationId: meta.organisationId ?? null,
      invitationId: meta.invitationId ?? null,
      idempotencyKey: key ?? null,
      status: 'queued',
      attempts: 0,
    }
    if (key) {
      // A retry of the same logical message never creates a second queue row.
      await tx.$executeRaw`
        INSERT INTO auth_mail (ciphertext, kind, organisation_id, invitation_id, idempotency_key, status, attempts)
        VALUES (${data.ciphertext}, ${data.kind}, ${data.organisationId}::uuid, ${data.invitationId}::uuid, ${key}, 'queued', 0)
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`
    } else {
      await tx.authMail.create({ data })
    }
  }

  async enqueue(tx: Prisma.TransactionClient, to: string, subject: string, path: string, meta: MailMeta = {}, origin = process.env.APP_ORIGIN) {
    const url = `${origin}${path}`
    await this.enqueueMessage(tx, {
      to, subject,
      text: `${subject}\n\n${url}`,
      html: `<p>${escapeHtml(subject)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
      headers: { 'X-Auto-Response-Suppress': 'All, OOF, AutoReply', 'X-Disable-Tracking': '1' },
    }, meta)
  }

  async statusSummary() {
    const [counts, failures] = await Promise.all([
      this.db.authMail.groupBy({ by: ['status'], _count: { _all: true } }),
      this.db.authMail.findMany({
        where: { status: { in: ['temporary_failure', 'permanent_failure', 'exhausted'] } },
        orderBy: { sentAt: 'desc' },
        take: 20,
        select: { id: true, kind: true, status: true, attempts: true, lastError: true, sentAt: true, availableAt: true },
      }),
    ])
    const byStatus = new Map(counts.map(c => [c.status, c._count._all]))
    return {
      queued: byStatus.get('queued') ?? 0,
      sending: byStatus.get('sending') ?? 0,
      accepted: byStatus.get('accepted') ?? 0,
      temporaryFailure: byStatus.get('temporary_failure') ?? 0,
      permanentFailure: byStatus.get('permanent_failure') ?? 0,
      exhausted: byStatus.get('exhausted') ?? 0,
      providerAcceptanceOnly: true,
      confirmedDeliverySupported: false,
      recentFailures: failures.map(f => ({
        id: f.id,
        kind: f.kind,
        status: f.status,
        attempts: f.attempts,
        reason: f.lastError,
        lastAttemptAt: f.sentAt,
        nextRetryAt: f.status === 'temporary_failure' ? f.availableAt : null,
      })),
    }
  }

  private async invalidInvitationReason(job: MailJob) {
    const { kind, organisationId, invitationId } = job

    if (kind === 'platform_admin_invite') {
      if (!invitationId) return 'PLATFORM_INVITATION_INVALID'
      const [row] = await this.db.$queryRaw<{ reason: string | null }[]>`
        SELECT CASE
          WHEN accepted_at IS NOT NULL THEN 'PLATFORM_INVITATION_ALREADY_USED'
          WHEN revoked_at IS NOT NULL OR status = 'revoked' THEN 'PLATFORM_INVITATION_REVOKED'
          WHEN expires_at <= clock_timestamp() THEN 'PLATFORM_INVITATION_EXPIRED'
          WHEN status <> 'pending' THEN 'PLATFORM_INVITATION_INVALID'
          ELSE NULL
        END AS reason
        FROM platform_admin_invitations
        WHERE id = ${invitationId}::uuid`
      return row ? row.reason : 'PLATFORM_INVITATION_INVALID'
    }

    // Ordinary authentication emails are unaffected.
    if (kind !== 'invitation' && (!organisationId || !invitationId)) return null
    if (!organisationId || !invitationId) return 'INVITATION_INVALID'

    return this.db.$transaction(async tx => {
      await tx.$queryRaw`
        SELECT set_config(
          'app.organisation_id',
          ${organisationId},
          true
        )
      `

      const [row] = await tx.$queryRaw<
        { reason: string | null }[]
      >`
        SELECT CASE
          WHEN i.accepted_at IS NOT NULL
            THEN 'INVITATION_ALREADY_USED'
          WHEN i.revoked_at IS NOT NULL
            THEN 'INVITATION_REVOKED'
          WHEN i.expires_at <= clock_timestamp()
            THEN 'INVITATION_EXPIRED'
          WHEN e.status <> 'invited'
            OR e.membership_id IS NOT NULL
            OR e.email <> i.email
            OR e.role <> i.role
            OR o.status <> 'ACTIVE'
            THEN 'INVITATION_INVALID'
          ELSE NULL
        END AS reason
        FROM invitations i
        JOIN employees e
          ON e.id = i.employee_id
          AND e.organisation_id = i.organisation_id
        JOIN organisations o
          ON o.id = i.organisation_id
        WHERE i.id = ${invitationId}::uuid
          AND i.organisation_id = ${organisationId}::uuid
      `

      return row ? row.reason : 'INVITATION_INVALID'
    })
  }

  private async mirrorAll(updates: MailMirror[]) {
    if (!updates.length) return
    // One short transaction for the whole tick, grouped by tenant, rather than
    // one nested transaction per message.
    await this.db.$transaction(async tx => {
      const groups = new Map<string, MailMirror[]>()
      for (const update of updates) {
        const group = groups.get(update.organisationId) ?? []
        group.push(update)
        groups.set(update.organisationId, group)
      }
      for (const [organisationId, rows] of groups) {
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
        for (const row of rows) await tx.invitation.updateMany({ where: { id: row.invitationId, organisationId }, data: {
          deliveryStatus: row.status, lastFailureReason: row.reason, lastSentAt: row.sentAt,
          ...(row.providerMessageId && { providerMessageId: row.providerMessageId }),
        } })
      }
    })
  }

  @Interval(5000)
  async deliver() {
    if (this.stopped) return
    const run = runExclusiveJob('auth-mail-delivery', async () => {
      if (this.stopped) return
      const mirrors: MailMirror[] = []
      // Recover stale `sending` jobs from crashed workers without exceeding MAX_ATTEMPTS.
      const exhaustedStuck = await this.db.$queryRaw<{
        organisationId: string | null; invitationId: string | null; lastError: string | null; sentAt: Date | null
      }[]>`
        UPDATE auth_mail
        SET status='exhausted', last_error=COALESCE(last_error, 'DELIVERY_INTERRUPTED')
        WHERE status='sending' AND sent_at < clock_timestamp() - interval '5 minutes' AND attempts >= ${MAX_ATTEMPTS}
        RETURNING organisation_id AS "organisationId", invitation_id AS "invitationId", last_error AS "lastError", sent_at AS "sentAt"`
      for (const row of exhaustedStuck) {
        if (row.invitationId && row.organisationId) {
          mirrors.push({
            invitationId: row.invitationId, organisationId: row.organisationId,
            status: 'exhausted', providerMessageId: null, reason: row.lastError, sentAt: row.sentAt ?? new Date(),
          })
        }
      }
      await this.db.$executeRaw`
        UPDATE auth_mail
        SET status='temporary_failure', available_at=clock_timestamp()
        WHERE status='sending' AND sent_at < clock_timestamp() - interval '5 minutes' AND attempts < ${MAX_ATTEMPTS}`

      const jobs = await this.db.$queryRaw<MailJob[]>`
        UPDATE auth_mail SET attempts=attempts+1, status='sending', sent_at=clock_timestamp(),
          available_at=clock_timestamp()+make_interval(secs=>greatest(90, power(2,attempts)::int * 15))
        WHERE id IN (SELECT id FROM auth_mail WHERE status IN ('queued','temporary_failure')
          AND available_at<=clock_timestamp() AND attempts<${MAX_ATTEMPTS}
          ORDER BY available_at LIMIT 5 FOR UPDATE SKIP LOCKED)
        RETURNING id,kind,ciphertext,organisation_id AS "organisationId",invitation_id AS "invitationId",attempts,sent_at AS "sentAt"`
      if (!jobs.length) {
        await this.mirrorAll(mirrors)
        return
      }
      const transport = this.transport()
      this.activeTransport = transport
      try {
        await Promise.all(jobs.map(async job => {
          try {
            if (this.stopped) return
            const invalidReason = await this.invalidInvitationReason(job)
            if (invalidReason) {
              const status: MailDeliveryStatus = 'permanent_failure'
              await this.db.authMail.update({ where: { id: job.id }, data: {
                status, lastError: invalidReason, providerMessageId: null, acceptedAt: null,
              } })
              if (job.invitationId && job.organisationId) mirrors.push({ invitationId: job.invitationId,
                organisationId: job.organisationId, status, providerMessageId: null, reason: invalidReason, sentAt: job.sentAt })
              log.info({ event: 'mail.invitation_suppressed', job: 'auth-mail', mailId: job.id, kind: job.kind, reason: invalidReason })
              return
            }
            if (this.stopped) return
            const message = JSON.parse(open(job.ciphertext, 'auth-mail')) as MailMessage
            const info = await transport.sendMail({ ...message, from: process.env.MAIL_FROM,
              messageId: `<${job.id}@nthawi.tech>` })
            const rejected = (info.rejected ?? []).length
            const pending = (info.pending ?? []).length
            const acceptedCount = (info.accepted ?? []).length
            const status: MailDeliveryStatus = rejected
              ? 'permanent_failure'
              : pending
                ? (job.attempts >= MAX_ATTEMPTS ? 'exhausted' : 'temporary_failure')
                : acceptedCount > 0
                  ? 'accepted'
                  : (job.attempts >= MAX_ATTEMPTS ? 'exhausted' : 'temporary_failure')
            const reason = rejected ? 'PROVIDER_REJECTED' : pending ? 'PROVIDER_DEFERRED' : acceptedCount === 0 ? 'PROVIDER_NO_RECIPIENT_ACCEPTED' : null
            const providerMessageId = status === 'accepted' && typeof info.messageId === 'string' ? info.messageId.slice(0, 200) : null
            await this.db.authMail.update({ where: { id: job.id }, data: { status,
              providerMessageId, lastError: reason, acceptedAt: status === 'accepted' ? new Date() : null } })
            if (job.invitationId && job.organisationId) mirrors.push({ invitationId: job.invitationId,
              organisationId: job.organisationId, status, providerMessageId, reason, sentAt: job.sentAt })
            if (status === 'accepted') log.info({ event: 'mail.provider_accepted', job: 'auth-mail', mailId: job.id, kind: job.kind, attempts: job.attempts, providerAccepted: true })
            else log.warn({ event: 'mail.delivery_failed', job: 'auth-mail', mailId: job.id, kind: job.kind, attempts: job.attempts, status, reason })
          } catch (error) {
            if (this.stopped) return
            const reason = failureReason(error)
            const status: MailDeliveryStatus = isPermanent(error) ? 'permanent_failure'
              : job.attempts >= MAX_ATTEMPTS ? 'exhausted' : 'temporary_failure'
            await this.db.authMail.update({ where: { id: job.id }, data: {
              status, lastError: reason, providerMessageId: null, acceptedAt: null,
            } })
            if (job.invitationId && job.organisationId) mirrors.push({ invitationId: job.invitationId,
              organisationId: job.organisationId, status, providerMessageId: null, reason, sentAt: job.sentAt })
            log.warn({ event: 'mail.delivery_failed', job: 'auth-mail', mailId: job.id, kind: job.kind, attempts: job.attempts, status, reason })
          }
        }))
      } finally {
        if (this.activeTransport === transport) this.activeTransport = null
        transport.close()
        if (!this.stopped) await this.mirrorAll(mirrors)
      }
    })
    this.activeDelivery = run
    try {
      await run
    } finally {
      if (this.activeDelivery === run) this.activeDelivery = null
    }
  }

  @Interval(3600_000)
  async clean() {
    await runExclusiveJob('auth-maintenance', async () => {
      const now = new Date()
      const terminalOld = new Date(now.getTime() - 86400_000)
      const acceptedOld = new Date(now.getTime() - 7 * 86400_000)
      const exhausted = await this.db.authMail.count({ where: { status: { in: ['exhausted', 'permanent_failure'] }, sentAt: { lt: terminalOld } } })
      if (exhausted) log.warn({ event: 'mail.retry_exhausted', job: 'auth-mail', count: exhausted })
      await this.db.$transaction([
        this.db.authToken.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.session.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.rateLimitCounter.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.authMail.deleteMany({ where: { OR: [
          { status: 'accepted', acceptedAt: { lt: acceptedOld } },
          { status: { in: ['exhausted', 'permanent_failure'] }, sentAt: { lt: terminalOld } },
        ] } }),
      ])
    })
  }
}

export function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
}
