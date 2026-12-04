import { PassThrough } from 'node:stream'
import pino from 'pino'
import { logRedactionPaths } from '../src/common/diagnostics'

it('redacts credentials and nested location evidence before writing structured logs', async () => {
  const record = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const stream = new PassThrough()
    stream.once('data', chunk => {
      try { resolve(JSON.parse(chunk.toString())) }
      catch (error) { reject(error) }
    })
    const logger = pino({ redact: { paths: logRedactionPaths, censor: '[REDACTED]' } }, stream)
    logger.info({
      event: 'synthetic_redaction_check',
      pin: 'SYNTHETIC_PIN_12345',
      qrToken: 'SYNTHETIC_QR_TOKEN',
      token: 'SYNTHETIC_TOKEN',
      credential: { method: 'QR', token: 'SYNTHETIC_NESTED_TOKEN' },
      credentials: { qrToken: 'SYNTHETIC_NESTED_QR' },
      location: { latitude: -13.95, longitude: 33.78 },
      req: { body: {
        credential: { pin: 'SYNTHETIC_BODY_PIN' },
        location: { latitude: -15.78, longitude: 35.00 },
      } },
    })
  })

  expect(record).toMatchObject({
    pin: '[REDACTED]',
    qrToken: '[REDACTED]',
    token: '[REDACTED]',
    credential: '[REDACTED]',
    credentials: '[REDACTED]',
    location: '[REDACTED]',
    req: { body: { credential: '[REDACTED]', location: '[REDACTED]' } },
  })
  expect(JSON.stringify(record)).not.toMatch(/SYNTHETIC_|-13\.95|33\.78|-15\.78|35\.00/)
})
