import * as argon from 'argon2'
import type { WorkplaceCredential } from '@prisma/client'
import { digest } from '../../common/secrets'
import type { Tx } from '../../database/tenant'
import { pepperPin } from '../workforce/workplaces.service'
import type { AttemptInput } from './attempt.dto'

type Credential = AttemptInput['credential']
type ActiveCredential = Pick<WorkplaceCredential, 'credentialVersion' | 'qrTokenDigest' | 'pinHash'>

export async function credentialWorkplace(tx: Tx, organisationId: string, input: Credential) {
  if (input.method === 'PIN') return input.workplaceId
  const active = await tx.workplaceCredential.findFirst({
    where: { organisationId, qrTokenDigest: digest(input.token!), status: 'ACTIVE' },
    select: { workplaceId: true },
  })
  return active?.workplaceId
}

// The caller holds the employee lock (PIN limit) and the workplace lock (rotation).
export async function credentialRejection(
  tx: Tx, organisationId: string, employeeId: string, input: Credential, active: ActiveCredential, at: Date,
) {
  if (input.method === 'QR') return active.qrTokenDigest === digest(input.token!) ? null : 'invalid_qr'

  const key = digest(`attendance-pin:${organisationId}:${employeeId}`)
  const limit = await tx.rateLimitCounter.findUnique({ where: { key } })
  const inWindow = limit !== null && limit.expiresAt > at
  if (inWindow && limit.hits >= 8) return 'rate_limited'
  if (await argon.verify(active.pinHash, pepperPin(input.pin!))) return null

  const firstFailure = { hits: 1, expiresAt: new Date(at.getTime() + 900_000) }
  await tx.rateLimitCounter.upsert({
    where: { key }, create: { key, ...firstFailure },
    update: inWindow ? { hits: { increment: 1 } } : firstFailure,
  })
  return 'invalid_pin'
}
