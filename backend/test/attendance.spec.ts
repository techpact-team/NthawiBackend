import { arrival, departure, geofence } from '../src/modules/attendance/policy'
import { freshCapture, validWorkplaceBoundary } from '../src/common/location'
const time=(hhmm:string)=>new Date(`2026-11-26T${hhmm}:00+02:00`)
it.each([['06:58','ON_TIME'],['07:10','ON_TIME'],['07:11','LATE'],['08:00','LATE']])('classifies %s', (at,status)=>{
  expect(arrival(time(at),time('07:00'),10).arrivalStatus).toBe(status)
})
it.each([[40,10,'ACCEPTED'],[41,10,'REVIEW_REQUIRED'],[60,10,'REVIEW_REQUIRED'],[61,10,'REJECTED'],[2,51,'REVIEW_REQUIRED']] as const)(
  'tests distance %i with uncertainty %i',(distance,accuracy,expected)=>expect(geofence(distance,accuracy,50,50).status).toBe(expected))
it('uses actual elapsed seconds, independent of break allowance',()=>{
  expect(departure(time('16:55'),time('07:00'),time('17:00'))).toEqual({grossDurationSeconds:35700,departureStatus:'EARLY_DEPARTURE'})
})

it.each([[-120001,false],[-120000,true],[30000,true],[30001,false]] as const)(
  'checks the inclusive device time window at offset %i ms', (offset, expected) => {
    const at = time('07:00')
    expect(freshCapture(new Date(+at + offset).toISOString(), at)).toBe(expected)
  })

it('accepts a realistic acquisition, QR and network delay inside 120 seconds', () => {
  const capturedAt = time('07:00')
  // GPS acquisition (45 s), QR decode (15 s), a slow device (20 s), then
  // network and request processing (30 s) total 110 seconds.
  const submittedAt = new Date(+capturedAt + 110_000)
  expect(freshCapture(capturedAt.toISOString(), submittedAt)).toBe(true)
  expect(freshCapture(capturedAt.toISOString(), new Date(+capturedAt + 120_001))).toBe(false)
})

it('rejects non-finite workplace boundaries and accepts a point close to a zero axis', () => {
  const boundary = { latitude:1e-8, longitude:0, radiusMeters:1, maxAccuracyMetres:500 }
  expect(validWorkplaceBoundary(boundary)).toBe(true)
  for (const value of [NaN, Infinity, -Infinity]) {
    for (const key of Object.keys(boundary)) expect(validWorkplaceBoundary({...boundary,[key]:value})).toBe(false)
  }
})
