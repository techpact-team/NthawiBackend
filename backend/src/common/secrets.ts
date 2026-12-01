import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

export const token = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export function secretKey() {
  const key = Buffer.from(process.env.CREDENTIAL_KEY ?? '', 'base64')
  if (key.length !== 32) throw Error('CREDENTIAL_KEY must contain 32 random bytes encoded as base64.')
  return key
}
export function seal(value: string, purpose: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', secretKey(), iv)
  cipher.setAAD(Buffer.from(purpose))
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}
export function open(value: string, purpose: string) {
  const bytes = Buffer.from(value, 'base64')
  const cipher = createDecipheriv('aes-256-gcm', secretKey(), bytes.subarray(0, 12))
  cipher.setAAD(Buffer.from(purpose))
  cipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
}
