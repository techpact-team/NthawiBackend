import { Controller, Get, Header, Module, Param, Query, UseGuards } from '@nestjs/common'
import { Tenants } from '../../database/tenant'
import { AttendanceModule, RangeQuery, Register } from '../attendance/attendance.module'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'

type Rows=Awaited<ReturnType<Register['rows']>>
export function summary(rows:Rows) {
  const expected=rows.length,checkedIn=rows.filter(r=>r.checkIn).length
  const count=(status:string)=>rows.filter(r=>r.attendanceStatus===status).length
  const onTime=count('on_time')
  return {expected,checkedIn,onTime,late:count('late'),absent:count('absent'),overdue:count('not_checked_in'),notYet:count('not_due'),
    working:rows.filter(r=>r.sessionStatus==='OPEN').length,incomplete:rows.filter(r=>r.sessionStatus==='INCOMPLETE').length,
    checkedOut:rows.filter(r=>r.sessionStatus==='COMPLETED').length,
    grossDurationSeconds:rows.reduce((n,r)=>n+(r.grossDurationSeconds ?? 0),0),
    attendancePercent:expected?100*checkedIn/expected:null,punctualityPercent:checkedIn?100*onTime/checkedIn:null}
}
export function csvCell(value:unknown) {
  const text=String(value ?? '')
  return `"${(/^[\s]*[=+\-@]|^[\t\r\n]/.test(text)?"'":'')+text.replace(/"/g,'""')}"`
}
@Controller('organisations/:org')
@UseGuards(SessionGuard)
class ReportsController {
  constructor(private tenants:Tenants,private register:Register) {}
  @Get('dashboard/summary') total(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>summary(await this.register.rows(tx,c,q)))
  }
  @Get(['reports/attendance','reports/punctuality','reports/working-hours'])
  trends(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const groups=new Map<string,Rows>()
      for(const r of await this.register.rows(tx,c,q)) {
        const key=`${r.date}:${r.workplaceId}`
        if(!groups.has(key)) groups.set(key,[])
        groups.get(key)!.push(r)
      }
      return [...groups.values()].map(rows=>({date:rows[0].date,workplaceId:rows[0].workplaceId,...summary(rows)}))
    })
  }
  @Get('reports/export') @Header('Content-Type','text/csv; charset=utf-8') @Header('Content-Disposition','attachment; filename="attendance.csv"')
  export(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const rows=await this.register.rows(tx,c,q)
      return [['Work date','Employee ID','Workplace ID','Arrival','Check in','Check out','Elapsed seconds'],
        ...rows.map(r=>[r.date,r.employeeId,r.workplaceId,r.attendanceStatus,r.checkIn?.at,r.checkOut?.at,r.grossDurationSeconds])]
        .map(row=>row.map(csvCell).join(',')).join('\r\n')
    })
  }
}
@Module({imports:[AttendanceModule],controllers:[ReportsController]})
export class ReportsModule {}
