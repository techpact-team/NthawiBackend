import { Controller, Get, Header, Module, Param, Query, UseGuards } from '@nestjs/common'
import { Tenants } from '../../database/tenant'
import { AttendanceModule, RangeQuery, Register } from '../attendance/attendance.module'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractCsv, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiRangeQuery } from '../../common/api-contract.decorators'
import { DashboardSummaryResponse, DashboardTrendResponse } from '../../common/api-contract.dto'

type Rows=Awaited<ReturnType<Register['rows']>>
export function summary(rows:Rows) {
  const expected=rows.length,checkedIn=rows.filter(r=>r.checkIn).length
  const count=(status:string)=>rows.filter(r=>r.attendanceStatus===status).length
  const onTime=count('on_time')
  const durations=rows.flatMap(r=>r.grossDurationSeconds===null?[]:[r.grossDurationSeconds])
  return {expected,checkedIn,onTime,late:count('late'),absent:count('absent'),overdue:count('not_checked_in'),notYet:count('not_due'),
    working:rows.filter(r=>r.sessionStatus==='OPEN').length,incomplete:rows.filter(r=>r.sessionStatus==='INCOMPLETE').length,
    checkedOut:rows.filter(r=>r.sessionStatus==='COMPLETED').length,
    grossDurationSeconds:durations.length?durations.reduce((sum,seconds)=>sum+seconds,0):null,
    attendancePercent:expected?100*checkedIn/expected:null,punctualityPercent:checkedIn?100*onTime/checkedIn:null}
}
export function attendanceCsv(rows:Rows) {
  return [['Work date','Employee ID','Workplace ID','Arrival','Check in','Check out','Elapsed seconds'],
    ...rows.map(r=>[r.reportDate,r.employeeId,r.workplaceId,r.attendanceStatus,r.checkIn?.at,r.checkOut?.at,r.grossDurationSeconds])]
    .map(row=>row.map(csvCell).join(',')).join('\r\n')
}
export function csvCell(value:unknown) {
  const text=String(value ?? '')
  return `"${(/^[\s]*[=+\-@]|^[\t\r\n]/.test(text)?"'":'')+text.replace(/"/g,'""')}"`
}
@Controller('organisations/:org')
@UseGuards(SessionGuard)
@ApiCookieSession()
class ReportsController {
  constructor(private tenants:Tenants,private register:Register) {}
  @Get('dashboard/summary') @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'Summarize attendance for an inclusive local-date range.' }) @ApiContractResponse(200, DashboardSummaryResponse, 'Counts, duration totals and nullable percentage metrics.')
  total(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>summary(await this.register.rows(tx,c,q)))
  }
  @Get(['reports/attendance','reports/punctuality','reports/working-hours']) @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'Read daily attendance metrics grouped by date and workplace.' }) @ApiContractResponse(200, [DashboardTrendResponse], 'Daily role-scoped summaries. The three route names currently return the same summary fields.')
  trends(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const groups=new Map<string,Rows>()
      for(const r of await this.register.rows(tx,c,q)) {
        const key=`${r.reportDate}:${r.workplaceId}`
        if(!groups.has(key)) groups.set(key,[])
        groups.get(key)!.push(r)
      }
      return [...groups.values()].map(rows=>({date:rows[0].reportDate,workplaceId:rows[0].workplaceId,...summary(rows)}))
    })
  }
  @Get('reports/export') @Header('Content-Type','text/csv; charset=utf-8') @Header('Content-Disposition','attachment; filename="attendance.csv"') @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'Download attendance rows as CSV.' }) @ApiContractCsv('CSV attachment with work date, employee/workplace IDs, attendance state, event timestamps and elapsed seconds.')
  export(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const rows=await this.register.rows(tx,c,q)
      return attendanceCsv(rows)
    })
  }
}
@Module({imports:[AttendanceModule],controllers:[ReportsController]})
export class ReportsModule {}
