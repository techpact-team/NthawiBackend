import { Injectable, OnModuleInit } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Prisma } from '@prisma/client'
import nodemailer from 'nodemailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import { Database } from '../../database/database.module'
import { open, seal, secretKey } from '../../common/secrets'
import { log, runExclusiveJob } from '../../common/diagnostics'

export type MailKind = 'auth' | 'invitation'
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
  ciphertext: string
  organisationId: string | null
  invitationId: string | null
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

@Injectable()
export class AuthMail implements OnModuleInit {
  constructor(private db: Database) {}

  onModuleInit() {
    secretKey()
    const url = new URL(process.env.SMTP_URL ?? '')
    if (!['smtp:', 'smtps:'].includes(url.protocol) || !process.env.MAIL_FROM) throw Error('Configure transactional email.')
    // Optional one-shot provider authentication probe for release smoke tests.
    // Never printed: the URL contains credentials.
    if (process.env.NTHAWI_MAIL_PROBE === '1') void this.verify().catch(() => undefined)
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
      ciphertext: seal(JSON.stringify(message), 'auth-mail'),
      kind: meta.kind ?? 'auth',
      organisationId: meta.organisationId ?? null,
      invitationId: meta.invitationId ?? null,
      idempotencyKey: key ?? null,
      status: 'queued',
      attempts: 0,
    }
    if (key) {
      // A retry of the same logical message never creates a second queue row.
      await tx.authMail.upsert({ where: { idempotencyKey: key }, create: data, update: {} })
    } else {
      await tx.authMail.create({ data })
    }
  }

  async enqueue(tx: Prisma.TransactionClient, to: string, subject: string, path: string, meta: MailMeta = {}) {
    const url = `${process.env.APP_ORIGIN}${path}`
    await this.enqueueMessage(tx, {
      to, subject,
      text: `${subject}\n\n${url}`,
      html: `<p>${escapeHtml(subject)}</p><p><a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
      headers: { 'X-Auto-Response-Suppress': 'All, OOF, AutoReply' },
    }, meta)
  }

  private async mirrorAll(updates: {
    invitationId: string; organisationId: string; status: MailDeliveryStatus
    providerMessageId: string | null; reason: string | null
  }[]) {
    if (!updates.length) return
    // One short transaction for the whole tick, grouped by tenant, rather than
    // one nested transaction per message.
    await this.db.$transaction(async tx => {
      const groups = new Map<string, typeof updates>()
      for (const update of updates) {
        const group = groups.get(update.organisationId) ?? []
        group.push(update)
        groups.set(update.organisationId, group)
      }
      for (const [organisationId, rows] of groups) {
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
        for (const row of rows) await tx.invitation.updateMany({ where: { id: row.invitationId, organisationId }, data: {
          deliveryStatus: row.status, lastFailureReason: row.reason,
          ...(row.providerMessageId && { providerMessageId: row.providerMessageId }),
          ...(row.status === 'accepted' && { lastSentAt: new Date() }),
        } })
      }
    })
  }

  @Interval(5000)
  async deliver() {
    await runExclusiveJob('auth-mail-delivery', async () => {
      // A process that died after claiming a job leaves it in `sending`; make
      // those rows available again after a bounded window.
      await this.db.authMail.updateMany({ where: { status: 'sending', sentAt: { lt: new Date(Date.now() - 300_000) } },
        data: { status: 'temporary_failure', availableAt: new Date() } })
      const jobs = await this.db.$queryRaw<MailJob[]>`
        UPDATE auth_mail SET attempts=attempts+1, status='sending', sent_at=clock_timestamp(),
          available_at=now()+make_interval(secs=>greatest(90, power(2,attempts)::int * 15))
        WHERE id IN (SELECT id FROM auth_mail WHERE status IN ('queued','temporary_failure')
          AND available_at<=now() AND attempts<${MAX_ATTEMPTS}
          ORDER BY available_at LIMIT 5 FOR UPDATE SKIP LOCKED)
        RETURNING id,ciphertext,organisation_id AS "organisationId",invitation_id AS "invitationId"`
      if (!jobs.length) return
      const transport = this.transport()
      const mirrors: Parameters<AuthMail['mirrorAll']>[0] = []
      try {
        await Promise.all(jobs.map(async job => {
          try {
            const message = JSON.parse(open(job.ciphertext, 'auth-mail')) as MailMessage
            const info = await transport.sendMail({ ...message, from: process.env.MAIL_FROM,
              messageId: `<${job.id}@nthawi.tech>` })
            const rejected = (info.rejected ?? []).length
            const pending = (info.pending ?? []).length
            const status: MailDeliveryStatus = rejected ? 'permanent_failure' : pending ? 'temporary_failure' : 'accepted'
            const reason = rejected ? 'PROVIDER_REJECTED' : pending ? 'PROVIDER_DEFERRED' : null
            const providerMessageId = typeof info.messageId === 'string' ? info.messageId.slice(0, 200) : null
            await this.db.authMail.update({ where: { id: job.id }, data: { status,
              providerMessageId, lastError: reason, acceptedAt: status === 'accepted' ? new Date() : null } })
            if (job.invitationId && job.organisationId) mirrors.push({ invitationId: job.invitationId,
              organisationId: job.organisationId, status, providerMessageId, reason })
            if (status === 'accepted') log.info({ event: 'mail.provider_accepted', job: 'auth-mail' })
            else log.warn({ event: 'mail.delivery_failed', job: 'auth-mail', status })
          } catch (error) {
            const reason = failureReason(error)
            const status: MailDeliveryStatus = isPermanent(error) ? 'permanent_failure'
              : (await this.db.authMail.findUniqueOrThrow({ where: { id: job.id }, select: { attempts: true } })).attempts >= MAX_ATTEMPTS
                ? 'exhausted' : 'temporary_failure'
            await this.db.authMail.update({ where: { id: job.id }, data: { status, lastError: reason } })
            if (job.invitationId && job.organisationId) mirrors.push({ invitationId: job.invitationId,
              organisationId: job.organisationId, status, providerMessageId: null, reason })
            log.warn({ event: 'mail.delivery_failed', job: 'auth-mail', status })
          }
        }))
      } finally {
        transport.close()
        await this.mirrorAll(mirrors)
      }
    })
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
