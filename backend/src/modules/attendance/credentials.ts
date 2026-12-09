import * as argon from 'argon2'
import type { WorkplaceCredential } from '@prisma/client'
import { digest } from '../../common/secrets'
import type { Tx } from '../../database/tenant'
import { pepperPin } from '../workforce/workplaces.service'
import type { AttemptInput } from './attempt.dto'

type Credential = AttemptInput['credential']
type ActiveCredential = Pick<WorkplaceCredential, 'credentialVersion' | 'qrTokenDigest' | 'pinHash'>

export interface ResolvedWorkplace {
  id: string
  name: string
  timezone: string
  latitude: number
  longitude: number
  radiusMeters: number
  maxAccuracyMetres: number
  policyVersion: number
  credentialVersion: number
  qrTokenDigest: string
  pinHash: string
  day: Date
  assigned: boolean
}

/**
 * Resolve the active workplace credential, site policy and current assignment
 * in one locked statement. QR credentials are found by digest; PIN credentials
 * are addressed only by the caller's workplace id and never by a directory scan.
 * The site row lock keeps rotation and relocation from racing a verified receipt.
 */
export async function resolveWorkplace(
  tx: Tx, organisationId: string, employeeId: string, input: Credential, at: Date,
): Promise<ResolvedWorkplace | null> {
  const workplaceId = input.method === 'PIN' ? input.workplaceId! : null
  const qrDigest = input.method === 'QR' ? digest(input.token!) : null
  const [row] = await tx.$queryRaw<ResolvedWorkplace[]>`
    SELECT w.id, w.name, w.timezone, w.latitude, w.longitude,
      w.radius_metres AS "radiusMeters", w.max_accuracy_metres AS "maxAccuracyMetres",
      w.policy_version AS "policyVersion", wc.credential_version AS "credentialVersion",
      wc.qr_token_digest AS "qrTokenDigest", wc.pin_hash AS "pinHash",
      (${at}::timestamptz AT TIME ZONE w.timezone)::date AS "day",
      EXISTS (SELECT FROM employee_workplaces ew
        WHERE ew.organisation_id=w.organisation_id AND ew.employee_id=${employeeId}::uuid
          AND ew.workplace_id=w.id AND ew.effective_from<=(${at}::timestamptz AT TIME ZONE w.timezone)::date
          AND (ew.effective_to IS NULL OR ew.effective_to>=(${at}::timestamptz AT TIME ZONE w.timezone)::date)) AS assigned
    FROM workplace_credentials wc JOIN workplaces w
      ON w.id=wc.workplace_id AND w.organisation_id=wc.organisation_id
    WHERE wc.organisation_id=${organisationId}::uuid AND wc.status='ACTIVE' AND w.status='active'
      AND (${workplaceId}::uuid IS NULL OR wc.workplace_id=${workplaceId}::uuid)
      AND (${qrDigest}::text IS NULL OR wc.qr_token_digest=${qrDigest}::text)
    ORDER BY wc.workplace_id LIMIT 1 FOR SHARE OF wc,w`
  return row ?? null
}

/** Distinguishes a missing active credential from a missing or inactive site on the PIN path. */
export async function workplaceExists(tx: Tx, organisationId: string, workplaceId: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM workplaces WHERE organisation_id=${organisationId}::uuid AND id=${workplaceId}::uuid AND status='active' FOR SHARE`
  return !!row
}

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
