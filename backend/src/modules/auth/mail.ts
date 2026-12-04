import { Injectable, OnModuleInit } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { Prisma } from '@prisma/client'
import nodemailer from 'nodemailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import { Database } from '../../database/database.module'
import { open, seal, secretKey } from '../../common/secrets'
import { log, runExclusiveJob } from '../../common/diagnostics'

@Injectable()
export class AuthMail implements OnModuleInit {
  constructor(private db: Database) {}
  onModuleInit() {
    secretKey()
    const url = new URL(process.env.SMTP_URL ?? '')
    if (!['smtp:', 'smtps:'].includes(url.protocol) || !process.env.MAIL_FROM) throw Error('Configure transactional email.')
  }
  async enqueue(tx: Prisma.TransactionClient, to: string, subject: string, path: string) {
    const text = `${subject}\n\n${process.env.APP_ORIGIN}${path}`
    await tx.authMail.create({ data: { ciphertext: seal(JSON.stringify({ to, subject, text }), 'auth-mail') } })
  }
  @Interval(5000)
  async deliver() {
    await runExclusiveJob('auth-mail-delivery', async () => {
      const jobs = await this.db.$queryRaw<{id: string; ciphertext: string}[]>`
        UPDATE auth_mail SET attempts=attempts+1,
          available_at=now()+make_interval(secs=>greatest(90, power(2,attempts)::int * 15))
        WHERE id IN (SELECT id FROM auth_mail WHERE available_at <= now() AND attempts < 8
          ORDER BY available_at LIMIT 5 FOR UPDATE SKIP LOCKED)
        RETURNING id,ciphertext`
      if (!jobs.length) return
      const options:SMTPTransport.Options = {
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      }
      const transport = nodemailer.createTransport(process.env.SMTP_URL!, options)
      try {
        await Promise.all(jobs.map(async job => {
          try {
            const message = JSON.parse(open(job.ciphertext, 'auth-mail'))
            await transport.sendMail({ ...message, from:process.env.MAIL_FROM, messageId: `<${job.id}@nthawi>` })
            // SMTP acceptance is not confirmation of final recipient delivery.
            await this.db.authMail.deleteMany({ where: { id: job.id } })
            log.info({ event: 'mail.accepted', job: 'auth-mail' })
          } catch {
            log.warn({ event: 'mail.delivery_failed', job: 'auth-mail' })
          }
        }))
      } finally { transport.close() }
    })
  }
  @Interval(3600_000)
  async clean() {
    await runExclusiveJob('auth-maintenance', async () => {
      const now = new Date()
      const terminalMail = await this.db.authMail.count({ where: { attempts: 8, availableAt: { lt: new Date(now.getTime() - 86400_000) } } })
      if (terminalMail) log.warn({ event: 'mail.retry_exhausted', job: 'auth-mail', count: terminalMail })
      await this.db.$transaction([
        this.db.authToken.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.session.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.rateLimitCounter.deleteMany({ where: { expiresAt: { lt: now } } }),
        this.db.authMail.deleteMany({ where: { attempts: 8, availableAt: { lt: new Date(now.getTime() - 86400_000) } } }),
      ])
    })
  }
}
