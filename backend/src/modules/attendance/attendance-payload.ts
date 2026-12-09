import { createHmac } from 'node:crypto'
import { secretKey } from '../../common/secrets'
import type { AttemptInput } from './attempt.dto'

// Keep the Phase 36 receipt representation byte-for-byte stable for retry recovery.
export function requestFingerprint({action,credential,location,assertion}:AttemptInput) {
  const fields:unknown[]=[action,credential.method,credential.token,credential.pin,credential.workplaceId,
    location.latitude,location.longitude,location.accuracyMetres,new Date(location.capturedAt).toISOString()]
  if (assertion) fields.push([assertion.id,assertion.clientDataJSON,assertion.authenticatorData,assertion.signature,assertion.userHandle])
  return createHmac('sha256',secretKey()).update(JSON.stringify(fields)).digest('hex')
}

export function attendanceBinding(input:AttemptInput,siteId:string) {
  return `${siteId}:${requestFingerprint({...input,assertion:undefined})}`
}
