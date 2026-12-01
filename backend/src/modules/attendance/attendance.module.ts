import { BadRequestException, Body, Controller, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common'
import { Interval } from '@nestjs/schedule'
import { IsOptional, IsUUID, Matches } from 'class-validator'
import { Database } from '../../database/database.module'
import { Tenants, Tx, Workspace } from '../../database/tenant'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { generateShifts } from '../schedules/shifts'
import { workplaceScope } from '../workforce/workforcescope'
import { Employees } from '../workforce/employees.service'
import { Workplaces } from '../workforce/workplaces.service'
import { WorkforceModule } from '../workforce/workforce.module'
import { Schedules, SchedulesModule } from '../schedules/schedules.module'
import { Attendance, closeMissing, self } from './attendance.service'
import { record } from './records'
import { AttemptInput } from './attempt.dto'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractOneOfResponse, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiRangeQuery, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { AcceptedAttendanceReceiptResponse, AttendanceAttemptListItemResponse, AttendanceContextResponse, AttendanceRecordResponse, RejectedAttendanceReceiptResponse } from '../../common/api-contract.dto'

export class RangeQuery {
  @ApiProperty({ format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive local work date.' })
  @Matches(/^\d{4}-\d\d-\d\d$/) from!:string
  @ApiProperty({ format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Inclusive local work date; the span may not exceed 366 days.' })
  @Matches(/^\d{4}-\d\d-\d\d$/) to!:string
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional() @IsUUID() workplaceId?:string
  @ApiPropertyOptional({ format: 'uuid', description: 'Ignored for employee memberships; supervisors are scoped to assigned workplaces.' })
  @IsOptional() @IsUUID() employeeId?:string
}
export function dates(q:RangeQuery) {
  const gte=new Date(q.from),lte=new Date(q.to)
  if (!Number.isFinite(+gte) || !Number.isFinite(+lte) || gte.toISOString().slice(0,10)!==q.from || lte.toISOString().slice(0,10)!==q.to ||
    lte<gte || +lte-+gte>366*86400_000) throw new BadRequestException()
  return {gte,lte}
}
@Injectable()
export class Register {
  constructor(private db:Database,private sites:Workplaces,private schedules:Schedules,private employees:Employees) {}
  async rows(tx:Tx,c:Workspace,q:RangeQuery,personal=false) {
    const workDate=dates(q)
    const employeeId=personal || c.role==='EMPLOYEE'?(await self(tx,c)).id:q.employeeId
    await generateShifts(tx,c.organisationId,employeeId ?? null)
    const shifts=await tx.plannedShift.findMany({where:{organisationId:c.organisationId,employeeId,workplaceId:q.workplaceId,
      workplace:await workplaceScope(tx,c),workDate},include:{session:true},orderBy:[{workDate:'desc'},{id:'asc'}]})
    return shifts.map(s=>record(s,s.session))
  }
  async context(tx:Tx,c:Workspace) {
    const e=await self(tx,c)
    const [employee]=await this.employees.list(tx,c,e.id)
    const org=await tx.organisation.findUniqueOrThrow({where:{id:c.organisationId},select:{id:true,name:true,slug:true,timezone:true}})
    const [site]=employee.workplaceId ? await this.sites.list(tx,{...c,role:'EMPLOYEE'},employee.workplaceId) : []
    const [schedule]=employee.scheduleId?await this.schedules.list(tx,c,employee.scheduleId):[]
    return {employee,workplace:site ?? null,schedule:schedule ?? null,organisation:{...org,pinLength:5,allowPinEntry:true}}
  }
  @Interval(300_000)
  async reconcile() {
    const days=Number(process.env.LOCATION_RETENTION_DAYS ?? 14)
    if(!Number.isInteger(days) || days<1 || days>365) throw Error('Invalid location retention days')
    const rows=await this.db.$queryRaw<{id:string}[]>`SELECT ws_job_directory() AS id`
    for(const {id} of rows) await this.db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
      await closeMissing(tx,id)
      await tx.$executeRaw`UPDATE attendance_attempts SET latitude=NULL,longitude=NULL WHERE organisation_id=${id}::uuid
        AND latitude IS NOT NULL AND server_received_at<now()-make_interval(days=>${days}::int)`
    })
  }
}
@Controller('organisations/:org')
@UseGuards(SessionGuard)
@ApiCookieSession()
class AttendanceController {
  constructor(private tenants:Tenants,private attendance:Attendance,private register:Register) {}
  @Post('attendance/attempts') @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Submit an attendance clock attempt.' , description: 'HTTP 201 means the attempt was durably processed. A business rejection is returned as success:false with a receipt and does not create or change an attendance record.' }) @ApiContractOneOfResponse(201, [AcceptedAttendanceReceiptResponse, RejectedAttendanceReceiptResponse], 'Accepted clock event or persisted business-rejection receipt.')
  submit(@Actor() a:Identity,@Param('org') org:string,@Body() input:AttemptInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.submit(tx,c,input))
  }
  @Get('attendance/attempts/by-request/:id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Retrieve the signed-in employee’s attempt receipt by client request ID.' }) @ApiContractOneOfResponse(200, [AcceptedAttendanceReceiptResponse, RejectedAttendanceReceiptResponse], 'Previously persisted attempt receipt.')
  byRequest(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.receipt(tx,c,id,true))
  }
  @Get('attendance/attempts/:id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Retrieve the signed-in employee’s attempt receipt by attempt ID.' }) @ApiContractOneOfResponse(200, [AcceptedAttendanceReceiptResponse, RejectedAttendanceReceiptResponse], 'Previously persisted attempt receipt.')
  byId(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.receipt(tx,c,id,false))
  }
  @Get('attendance/me/today') @ApiOrganisationPath() @ApiOperation({ summary: 'Read the current employee’s workplace and schedule context.' }) @ApiContractResponse(200, AttendanceContextResponse, 'Current employee, assigned workplace and schedule. Missing assignments are null.')
  context(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.register.context(tx,c))
  }
  @Get('attendance/me/history') @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'Read the signed-in employee’s attendance history for an inclusive local-date range.' }) @ApiContractResponse(200, [AttendanceRecordResponse], 'Attendance records and planned shifts in the date range.')
  history(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.register.rows(tx,c,q,true))
  }
  @Get(['attendance','attendance/live','attendance/records','timesheets']) @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'Read attendance records for an inclusive local-date range.' }) @ApiContractResponse(200, [AttendanceRecordResponse], 'Role-scoped attendance records; optional employee and workplace filters apply.')
  rows(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.register.rows(tx,c,q))
  }
  @Get('attendance-attempts') @ApiOrganisationPath() @ApiRangeQuery() @ApiOperation({ summary: 'List persisted attendance attempts that were rejected or require review.' }) @ApiContractResponse(200, [AttendanceAttemptListItemResponse], 'Unaccepted attempt metadata. Successful verified attempts are omitted.')
  attempts(@Actor() a:Identity,@Param('org') org:string,@Query() q:RangeQuery) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      const {gte,lte}=dates(q)
      const sites=await tx.workplace.findMany({where:await workplaceScope(tx,c),select:{id:true}})
      const rows=await tx.attendanceAttempt.findMany({where:{organisationId:c.organisationId,
        employeeId:c.role==='EMPLOYEE'?(await self(tx,c)).id:q.employeeId,
        workplaceId:c.role==='OWNER'?q.workplaceId:{in:sites.map(w=>w.id)},verificationResult:{not:'ACCEPTED'},
        serverReceivedAt:{gte,lt:new Date(+lte+86400_000)}},select:{id:true,organisationId:true,employeeId:true,workplaceId:true,
          serverReceivedAt:true,action:true,rejectionReason:true,distanceMetres:true},orderBy:{serverReceivedAt:'desc'}})
      return rows.map(r=>({...r,at:r.serverReceivedAt,action:r.action.toLowerCase(),reason:r.rejectionReason,distanceMeters:r.distanceMetres}))
    })
  }
}
@Module({imports:[WorkforceModule,SchedulesModule],controllers:[AttendanceController],providers:[Attendance,Register],exports:[Register]})
export class AttendanceModule {}
