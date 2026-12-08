import { BadRequestException, Body, Controller, ForbiddenException, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common'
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
import { statusFields } from './personal-credentials'
import { timed } from '../../common/timing'
import { record } from './records'
import { AttemptInput } from './attempt.dto'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractOneOfResponse, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiRangeQuery, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { AcceptedAttendanceReceiptResponse, AttendanceAttemptListItemResponse, AttendanceContextResponse, AttendanceRecordResponse, RejectedAttendanceReceiptResponse } from '../../common/api-contract.dto'
import { log, runExclusiveJob, runTenantJobs } from '../../common/diagnostics'
import { AttendanceSecurityController } from './security.controller'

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
async function reportPeriod(tx:Tx,c:Workspace,q:RangeQuery) {
  dates(q)
  const [period]=await tx.$queryRaw<{gte:Date;lt:Date;timezone:string;serverNow:Date}[]>`
    SELECT ${q.from}::date::timestamp AT TIME ZONE timezone AS gte,
      (${q.to}::date+1)::timestamp AT TIME ZONE timezone AS lt, timezone,
      clock_timestamp()::timestamptz(3) AS "serverNow"
    FROM organisations WHERE id=${c.organisationId}::uuid`
  return period
}
@Injectable()
export class Register {
  constructor(private db:Database,private sites:Workplaces,private schedules:Schedules,private employees:Employees) {}
  async rows(tx:Tx,c:Workspace,q:RangeQuery,personal=false,period?:{gte:Date;lt:Date;timezone:string;serverNow:Date},knownEmployeeId?:string) {
    if (!period) dates(q)
    const {gte,lt,timezone,serverNow}=period ?? await reportPeriod(tx,c,q)
    const employeeId=knownEmployeeId ?? (personal || c.role==='EMPLOYEE'?(await self(tx,c)).id:q.employeeId)
    await generateShifts(tx,c.organisationId,employeeId ?? null)
    const shifts=await tx.plannedShift.findMany({where:{organisationId:c.organisationId,employeeId,workplaceId:q.workplaceId,
      workplace:!personal && c.role==='SUPERVISOR'?await workplaceScope(tx,c):undefined,
      scheduledStartAt:{gte,lt}},include:{session:true},orderBy:[{scheduledStartAt:'desc'},{id:'asc'}]})
    const calendar=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'})
    return shifts.map(s=>({...record(s,s.session,serverNow),reportDate:calendar.format(s.scheduledStartAt)}))
  }
  async context(tx:Tx,c:Workspace) {
    // One statement replaces the separate organisation, local-date and clock
    // round trips that this endpoint used to make.
    const [meta]=await timed('context_meta',()=>tx.$queryRaw<{
      day:Date;at:Date;gte:Date;lt:Date;id:string;name:string;slug:string;timezone:string;attendanceSecurity:string}[]>`
      SELECT (now() AT TIME ZONE timezone)::date AS day, clock_timestamp()::timestamptz(3) AS at,
        ((now() AT TIME ZONE timezone)::date::timestamp AT TIME ZONE timezone) AS gte,
        (((now() AT TIME ZONE timezone)::date+1)::timestamp AT TIME ZONE timezone) AS lt,
        id, name, slug, timezone, attendance_security AS "attendanceSecurity"
      FROM organisations WHERE id=${c.organisationId}::uuid`)
    const day=meta.day, clock=meta.at
    const employeeContext={...c,role:'EMPLOYEE'}
    const [employee]=await timed('context_employee',()=>this.employees.list(tx,employeeContext,undefined,day))
    if (!employee) throw new ForbiddenException()
    const org={id:meta.id,name:meta.name,slug:meta.slug,timezone:meta.timezone,attendanceSecurity:meta.attendanceSecurity}
    const [site]=employee.workplaceId ? await this.sites.list(tx,employeeContext,employee.workplaceId,day) : []
    const [schedule]=employee.scheduleId?await this.schedules.list(tx,employeeContext,employee.scheduleId,day):[]
    const date=day.toISOString().slice(0,10)
    const dayOfWeek=day.getUTCDay()
    const workingDay=schedule?.workingDays.find(d=>d.dayOfWeek===dayOfWeek)
    const scheduleDay=schedule ? {
      dayOfWeek,isRestDay:!workingDay,startTime:workingDay?.startTime ?? null,
      endTime:workingDay?.endTime ?? null,endsNextDay:workingDay?.endsNextDay ?? false,
    } : null
    const period={gte:meta.gte,lt:meta.lt,timezone:org.timezone,serverNow:clock}
    const records=await timed('context_records',()=>this.rows(tx,c,{from:date,to:date},true,period,employee.id))
    const open=await timed('context_open_session',()=>tx.attendanceSession.findFirst({where:{organisationId:c.organisationId,employeeId:employee.id,
      sessionStatus:'OPEN',shift:{scheduledEndAt:{gte:new Date(+clock-90*60_000)}}},include:{shift:true}}))
    // Credentials and readiness travel with the context so the clock screen no
    // longer needs a second tenant transaction to read /attendance/security/me.
    const credentials=await timed('context_credentials',()=>tx.personalCredential.findMany({where:{organisationId:c.organisationId,employeeId:employee.id},
      select:statusFields,orderBy:{createdAt:'desc'}}))
    return {employee,workplace:site ?? null,schedule:schedule ?? null,scheduleDay,organisation:{...org,pinLength:5,allowPinEntry:true},
      date,records,credentials,openSession:open?record(open.shift,open,clock):null}
  }
  @Interval(300_000)
  async reconcile() {
    await runExclusiveJob('attendance-reconciliation-and-retention', async () => {
      const days=Number(process.env.LOCATION_RETENTION_DAYS ?? 14)
      if(!Number.isInteger(days) || days<1 || days>365) throw Error('Invalid location retention days')
      const active=await this.db.$queryRaw<{id:string}[]>`SELECT ws_job_directory() AS id`
      const inactive=await this.db.$queryRaw<{id:string}[]>`SELECT ws_retention_directory() AS id`
      const organisations=[...new Set([...active,...inactive].map(({id})=>id))]
      await runTenantJobs('attendance-reconciliation-and-retention', organisations, async id => {
        await this.db.$transaction(async tx=>{
          await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
          await closeMissing(tx,id)
          const redacted=await tx.$executeRaw`UPDATE attendance_attempts SET latitude=NULL,longitude=NULL WHERE organisation_id=${id}::uuid
            AND latitude IS NOT NULL AND server_received_at<now()-make_interval(days=>${days}::int)`
          if (redacted) log.info({ event:'attendance.location_retention_applied', job:'attendance-retention', count:redacted })
        })
      })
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
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.submit(tx,c,input,a.sessionId))
  }
  @Get('attendance/attempts/by-request/:id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Retrieve the signed-in employee’s attempt receipt by client request ID.' }) @ApiContractOneOfResponse(200, [AcceptedAttendanceReceiptResponse, RejectedAttendanceReceiptResponse], 'Previously persisted attempt receipt.')
  byRequest(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.receipt(tx,c,id,true))
  }
  @Get('attendance/attempts/:id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Retrieve the signed-in employee’s attempt receipt by attempt ID.' }) @ApiContractOneOfResponse(200, [AcceptedAttendanceReceiptResponse, RejectedAttendanceReceiptResponse], 'Previously persisted attempt receipt.')
  byId(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.attendance.receipt(tx,c,id,false))
  }
  @Get('attendance/me/today') @ApiOrganisationPath() @ApiOperation({ summary: 'Read the current employee’s attendance readiness, workplace and schedule context.' }) @ApiContractResponse(200, AttendanceContextResponse, 'Current employee, assigned workplace and schedule for the organisation-local date. Missing assignments are null.')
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
      const {gte,lt}=await reportPeriod(tx,c,q)
      const sites=c.role==='SUPERVISOR'?await tx.workplace.findMany({where:{...await workplaceScope(tx,c),id:q.workplaceId},select:{id:true}}):null
      const rows=await tx.attendanceAttempt.findMany({where:{organisationId:c.organisationId,
        employeeId:c.role==='EMPLOYEE'?(await self(tx,c)).id:q.employeeId,
        workplaceId:sites?{in:sites.map(w=>w.id)}:q.workplaceId,verificationResult:{not:'ACCEPTED'},
        serverReceivedAt:{gte,lt}},select:{id:true,organisationId:true,employeeId:true,workplaceId:true,
          serverReceivedAt:true,action:true,rejectionReason:true,distanceMetres:true},orderBy:{serverReceivedAt:'desc'}})
      return rows.map(r=>({...r,at:r.serverReceivedAt,action:r.action.toLowerCase(),reason:r.rejectionReason,distanceMeters:r.distanceMetres}))
    })
  }
}
@Module({imports:[WorkforceModule,SchedulesModule],controllers:[AttendanceController,AttendanceSecurityController],providers:[Attendance,Register],exports:[Register]})
export class AttendanceModule {}
