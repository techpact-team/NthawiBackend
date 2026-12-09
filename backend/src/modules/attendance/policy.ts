export function geofence(distance:number,accuracy:number,radius:number,maximum:number) {
  if(accuracy>maximum) return { status:'REVIEW_REQUIRED', code:'low_accuracy', detail:'uncertainty_over_limit' } as const
  if(distance+accuracy<=radius) return { status:'ACCEPTED' } as const
  if(distance-accuracy>radius) return { status:'REJECTED', code:'outside_boundary' } as const
  return { status:'REVIEW_REQUIRED', code:'low_accuracy', detail:'boundary_overlap' } as const
}
export function arrival(at:Date,start:Date,grace:number) {
  const elapsed=at.getTime()-start.getTime()
  return {arrivalStatus:elapsed<=grace*60_000?'ON_TIME':'LATE',minutesAfterStart:Math.max(0,Math.floor(elapsed/60_000))}
}
export function departure(at:Date,start:Date,end:Date) {
  return {grossDurationSeconds:Math.floor((at.getTime()-start.getTime())/1000),
    departureStatus:at<end?'EARLY_DEPARTURE':at>end?'LATE_DEPARTURE':'ON_TIME'}
}
