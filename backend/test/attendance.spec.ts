import { arrival, departure, geofence } from '../src/modules/attendance/policy'
const time=(hhmm:string)=>new Date(`2026-11-26T${hhmm}:00+02:00`)
it.each([['06:58','ON_TIME'],['07:10','ON_TIME'],['07:11','LATE'],['08:00','LATE']])('classifies %s', (at,status)=>{
  expect(arrival(time(at),time('07:00'),10).arrivalStatus).toBe(status)
})
it.each([[40,10,'ACCEPTED'],[41,10,'REVIEW_REQUIRED'],[60,10,'REVIEW_REQUIRED'],[61,10,'REJECTED'],[2,51,'REVIEW_REQUIRED']] as const)(
  'tests distance %i with uncertainty %i',(distance,accuracy,expected)=>expect(geofence(distance,accuracy,50,50)).toBe(expected))
it('uses actual elapsed seconds, independent of break allowance',()=>{
  expect(departure(time('16:55'),time('07:00'),time('17:00'))).toEqual({grossDurationSeconds:35700,departureStatus:'EARLY_DEPARTURE'})
})
