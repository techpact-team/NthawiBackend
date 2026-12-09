import { randomBytes } from 'node:crypto'
import { attendanceBinding, requestFingerprint } from '../src/modules/attendance/attendance-payload'
import type { AttemptInput } from '../src/modules/attendance/attempt.dto'

it('binds the resolved workplace, QR/PIN, action and individual GPS fields without storing those secrets in the challenge',()=>{
  const previous=process.env.CREDENTIAL_KEY
  process.env.CREDENTIAL_KEY=randomBytes(32).toString('base64')
  try {
    const location={latitude:1,longitude:2,accuracyMetres:3,capturedAt:'2026-12-04T08:00:00Z'}
    const input:AttemptInput={action:'CHECK_IN',clientRequestId:'request',location,credential:{method:'PIN',workplaceId:'site',pin:'12345'}}
    const bound=attendanceBinding(input,'site')
    expect(bound).toMatch(/^site:[a-f0-9]{64}$/)
    expect(attendanceBinding(input,'other')).not.toEqual(bound)
    for (const changed of [
      {...input,action:'CHECK_OUT' as const}, {...input,credential:{...input.credential,pin:'12346'}},
      {...input,credential:{method:'QR' as const,token:'test'}},
      ...Object.keys(location).map(k=>({...input,location:{...location,[k]:k==='capturedAt'?'2026-12-04T08:01:00Z':9}})),
    ]) expect(attendanceBinding(changed,'site')).not.toEqual(bound)
    const signed={...input,assertion:{id:'id',signature:'sig',clientDataJSON:'data',authenticatorData:'auth'}}
    expect(attendanceBinding(signed,'site')).toEqual(bound)
    expect(requestFingerprint(signed)).not.toEqual(requestFingerprint(input))
  } finally {
    if (previous===undefined) delete process.env.CREDENTIAL_KEY
    else process.env.CREDENTIAL_KEY=previous
  }
})
