import pino from 'pino'

/** Shared structured logger. Never pass exception messages, request bodies or mail contents. */
export const logRedactionPaths = [
  'password', '*.password', 'body.password', 'req.body.password',
  'cookie', '*.cookie', 'req.headers.cookie',
  'authorization', '*.authorization', 'req.headers.authorization',
  'token', '*.token', 'activationToken', 'resetToken',
  'otp', '*.otp', 'secret', '*.secret', 'mfaSecret',
  'pin', '*.pin', 'pinHash', '*.pinHash', 'pin_hash', '*.pin_hash',
  'qrToken', '*.qrToken', 'qr_token', '*.qr_token',
  'qrTokenDigest', '*.qrTokenDigest', 'qr_token_digest', '*.qr_token_digest',
  'qrTokenCiphertext', '*.qrTokenCiphertext', 'qr_token_ciphertext', '*.qr_token_ciphertext',
  'credential', '*.credential', 'body.credential', 'req.body.credential',
  'registrationCode', '*.registrationCode', 'req.body.registrationCode',
  'credentials', '*.credentials', 'body.credentials', 'req.body.credentials',
  'location', '*.location', 'body.location', 'req.body.location',
  'latitude', '*.latitude', 'longitude', '*.longitude', 'coordinates', '*.coordinates',
]

export const log = pino({
  redact: { paths: logRedactionPaths, censor: '[REDACTED]' },
})

const activeJobs = new Set<string>()

/** Prevent overlapping interval executions inside one API process. */
export async function runExclusiveJob(name: string, work: () => Promise<void>) {
  if (activeJobs.has(name)) {
    log.info({ event: 'job.overlap_skipped', job: name })
    return
  }
  activeJobs.add(name)
  try {
    await work()
  } catch {
    log.error({ event: 'job.failed', job: name })
  } finally {
    activeJobs.delete(name)
  }
}

/** A tenant failure rolls back that tenant's transaction, is logged without identifiers, and does not stop the sweep. */
export async function runTenantJobs(name: string, ids: string[], work: (id: string) => Promise<void>) {
  for (const id of ids) {
    try {
      await work(id)
    } catch {
      log.warn({ event: 'job.tenant_failed', job: name })
    }
  }
}
