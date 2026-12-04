import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import * as argon from 'argon2'
import { TOTP } from 'otpauth'
import { Database } from '../../database/database.module'
import { digest, open, token } from '../../common/secrets'
import { ConsumeToken, LoginInput, RegisterInput } from './dto'
import { AuthMail } from './mail'
import { Tenants } from '../../database/tenant'
import { sessionLifetimeMs } from './session-cookie'
import { ApiError } from '../../common/api-error'

export const hashPassword = (value: string) => argon.hash(value, { type: argon.argon2id, memoryCost: 19456, timeCost: 3, parallelism: 1 })
export const safeUser = { id: true, fullName: true, email: true, phone: true } as const
export interface Identity { userId: string; sessionId: string; platformAdmin: boolean }

@Injectable()
export class AuthService {
  private dummyHash = hashPassword(token())
  constructor(private db: Database, private mail: AuthMail, private tenants: Tenants) {}

  private async issue(tx: Prisma.TransactionClient, user: { id: string; email: string }, purpose: 'ACTIVATE' | 'RESET') {
    const raw = token()
    await tx.authToken.create({ data: {
      userId: user.id, purpose, tokenHash: digest(raw), expiresAt: new Date(Date.now() + 1800_000),
    } })
    const activation = purpose === 'ACTIVATE'
    await this.mail.enqueue(tx, user.email, activation ? 'Activate your nthawi account' : 'Reset your nthawi password',
      `/${activation ? 'activate' : 'reset-password'}?token=${raw}`)
  }

  async register(input: RegisterInput) {
    const passwordHash = await hashPassword(input.password)
    await this.db.$transaction(async tx => {
      const inserted = await tx.user.createMany({ data: { email: input.email, fullName: input.fullName, passwordHash }, skipDuplicates: true })
      const user = await tx.user.findUniqueOrThrow({ where: { email: input.email } })
      if (inserted.count && input.organisationName) await this.tenants.provision(tx, user.id, user.email, input.organisationName)
      if (inserted.count || user.status === 'PENDING') await this.issue(tx, user, 'ACTIVATE')
    })
  }
  async recover(email: string) {
    await this.db.$transaction(async tx => {
      const [user] = await tx.$queryRaw<{ id: string; email: string }[]>`
        SELECT id, email FROM users WHERE email=${email} AND status='ACTIVE' FOR UPDATE`
      if (user) await this.issue(tx, user, 'RESET')
    })
  }
  async consume(input: ConsumeToken, purpose: 'ACTIVATE' | 'RESET') {
    const key = await this.db.authToken.findUnique({
      where: { tokenHash: digest(input.token) }, select: { id: true, userId: true, purpose: true, consumedAt: true, expiresAt: true },
    })
    if (!key || key.purpose !== purpose || key.consumedAt || key.expiresAt <= new Date()) throw new BadRequestException()
    // Hash only for a live token, outside the transaction. Recheck eligibility under the user lock.
    const passwordHash = await hashPassword(input.password)
    await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${key.userId}::uuid FOR UPDATE`
      const used = await tx.authToken.updateMany({ where: { id: key.id, consumedAt: null, expiresAt: { gt: new Date() } }, data: { consumedAt: new Date() } })
      if (!used.count) throw new BadRequestException()
      const activated = purpose === 'ACTIVATE'
      const changed = await tx.user.updateMany({ where: { id: key.userId, status: activated ? 'PENDING' : 'ACTIVE' },
        data: { passwordHash, ...(activated && { status: 'ACTIVE', emailVerifiedAt: new Date() }) } })
      if (!changed.count) throw new BadRequestException()
      await tx.authToken.updateMany({ where: { userId: key.userId, consumedAt: null }, data: { consumedAt: new Date() } })
      await tx.session.updateMany({ where: { userId: key.userId, revokedAt: null }, data: { revokedAt: new Date() } })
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
        if (admin?.status !== 'ACTIVE' || !user.emailVerifiedAt) throw new UnauthorizedException()
        const otp = new TOTP({ secret: open(admin.encryptedSecret, `mfa:${user.id}`) })
        const time = Date.now()
        const delta = otp.validate({ token: input.otp ?? '', timestamp: time, window: 1 })
        if (delta === null) throw new UnauthorizedException()
        const counter = BigInt(Math.floor(time / 30_000) + delta)
        if (counter <= admin.lastCounter) throw new UnauthorizedException()
        await tx.platformAdmin.updateMany({ where: { id: admin.id }, data: { lastCounter: counter } })
      }
      const session = await tx.session.create({ data: {
        userId: user.id, tokenHash: digest(raw), expiresAt: new Date(Date.now() + sessionLifetimeMs), audience, mfaVerified,
      } })
      if (mfaVerified) await tx.platformAuthAudit.createMany({data:{action:'login',userId:user.id}})
      await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } })
      return { userId: user.id, sessionId: session.id, platformAdmin: mfaVerified }
    })
    return { raw, identity }
  }
  async authenticate(raw: string, audience: 'ordinary' | 'platform' = 'ordinary'): Promise<Identity> {
    const session = await this.db.session.findUnique({
      where: { tokenHash: digest(raw) },
      select: { id: true, userId: true, revokedAt: true, expiresAt: true, lastActivityAt: true, mfaVerified: true, audience:true,
        user: { select: { status: true, platformAdmin: { select: { status: true } } } } },
    })
    if (!session || session.audience !== audience || session.revokedAt || session.user.status !== 'ACTIVE') throw new UnauthorizedException()
    if (session.expiresAt <= new Date()) throw new ApiError('SESSION_EXPIRED')
    if (audience === 'platform' && (!session.mfaVerified || session.user.platformAdmin?.status !== 'ACTIVE')) throw new UnauthorizedException()
    if (Date.now() - session.lastActivityAt.getTime() > 300_000) {
      await this.db.session.updateMany({ where: { id: session.id, lastActivityAt: session.lastActivityAt, revokedAt: null }, data: { lastActivityAt: new Date() } })
    }
    return { sessionId: session.id, userId: session.userId, platformAdmin: audience === 'platform' }
  }
  async describe(identity: Identity) {
    const user = await this.db.user.findUniqueOrThrow({ where: { id: identity.userId }, select: safeUser })
    return { user, platformAdmin: identity.platformAdmin, memberships: await this.tenants.list(identity.userId) }
  }
  async logout(identity: Identity) {
    await this.db.$transaction(async tx => {
      await tx.session.updateMany({ where: { id: identity.sessionId }, data: { revokedAt: new Date() } })
      if (identity.platformAdmin) await tx.platformAuthAudit.createMany({data:{action:'logout',userId:identity.userId}})
    })
  }
  async deactivate(identity: Identity, password: string) {
    await this.db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id=${identity.userId}::uuid FOR UPDATE`
      const user = await tx.user.findUniqueOrThrow({ where: { id: identity.userId } })
      if (!await argon.verify(user.passwordHash, password)) throw new UnauthorizedException()
      await tx.user.update({ where: { id: user.id }, data: { status: 'INACTIVE' } })
      await tx.session.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } })
    })
  }
}
