import { AttendanceSession, PlannedShift } from '@prisma/client'

export function record(shift:PlannedShift,session:AttendanceSession|null,serverNow=new Date()) {
  const now=+serverNow
  const attendanceStatus=session?session.arrivalStatus.toLowerCase():now>+shift.scheduledEndAt?'absent':
    now>+shift.scheduledStartAt+shift.graceMinutes*60_000?'not_checked_in':'not_due'
  const clock=(at:Date)=>at.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',timeZone:shift.timezone})
  const event=(at:Date,method:string)=>({at:at.toISOString(),method:method.toLowerCase(),verification:method==='CORRECTION'?'corrected':'verified'})
  return { id:session?.id ?? shift.id,plannedShiftId:shift.id,organisationId:shift.organisationId,employeeId:shift.employeeId,workplaceId:shift.workplaceId,
    date:shift.workDate.toISOString().slice(0,10),scheduledStart:clock(shift.scheduledStartAt),scheduledEnd:clock(shift.scheduledEndAt),
    graceMinutes:shift.graceMinutes,breakMinutes:shift.plannedBreakMinutes,timezone:shift.timezone,
    scheduledStartAt:shift.scheduledStartAt.toISOString(),scheduledEndAt:shift.scheduledEndAt.toISOString(),
    attendanceStatus,arrivalStatus:session?.arrivalStatus ?? 'NOT_RECORDED',sessionStatus:
      session?.sessionStatus==='OPEN' && now>+shift.scheduledEndAt+90*60_000?'INCOMPLETE':session?.sessionStatus ?? null,
    grossDurationSeconds:session?.sessionStatus==='COMPLETED' && session.checkOutAt
      ? Math.floor((+session.checkOutAt-+session.checkInAt)/1000) : null,
    ...(session && {checkIn:event(session.checkInAt,session.checkInMethod)}),
    ...(session?.checkOutAt && {checkOut:event(session.checkOutAt,session.checkOutMethod!)}),
  }
}
