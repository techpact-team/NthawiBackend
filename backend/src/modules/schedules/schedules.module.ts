import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common'
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsInt, IsOptional, IsString, Length, Matches, Max, Min, ValidateIf, ValidateNested } from 'class-validator'
import { Type } from 'class-transformer'
import { Interval } from '@nestjs/schedule'
import { audit, requireRole, Tenants, Tx, Workspace } from '../../database/tenant'
import { Database } from '../../database/database.module'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { effective, localDate } from '../workforce/workforcescope'
import { generateShifts, reconcileFutureShifts } from './shifts'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { ScheduleResponse } from '../../common/api-contract.dto'
import { runExclusiveJob, runTenantJobs } from '../../common/diagnostics'

class ScheduleHoursInput {
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '08:00' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!:string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '17:00' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime!:string
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 })
  @IsInt() @Min(0) @Max(240) breakMinutes!:number
}
class ScheduleDayOverrideInput extends ScheduleHoursInput {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 6, description: 'A weekday selected in days; Sunday=0 through Saturday=6.' })
  @IsInt() @Min(0) @Max(6) dayOfWeek!:number
}
export class ScheduleInput extends ScheduleHoursInput {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @IsString() @Length(1,120) name!: string
  @ApiProperty({ type: [Number], minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 0, maximum: 6 }, example: [1,2,3,4,5] })
  @IsArray() @ArrayUnique() @ArrayMinSize(1) @ArrayMaxSize(7) @IsInt({each:true}) @Min(0,{each:true}) @Max(6,{each:true}) days!:number[]
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 })
  @IsInt() @Min(0) @Max(240) graceMinutes!:number
  @ApiPropertyOptional({ type: [ScheduleDayOverrideInput], maxItems: 7, description: 'Replace the default hours and break for selected working days. Include each weekday at most once.' })
  @ValidateIf((_,value)=>value!==undefined) @IsArray() @ArrayMaxSize(7)
  @ArrayUnique((day:ScheduleDayOverrideInput)=>day?.dayOfWeek) @ValidateNested({each:true}) @Type(()=>ScheduleDayOverrideInput)
  dayOverrides?:ScheduleDayOverrideInput[]
  @ApiPropertyOptional({ enum: [false], description: 'Flexible schedules are not supported by this API.' })
  @IsOptional() @Equals(false) flexible?:boolean
}
@Injectable()
export class Schedules {
  constructor(private db:Database) {}
  async list(tx:Tx,c:Workspace,id?:string,day?:Date) {
    const localDay = c.role==='OWNER' ? day : day ?? await localDate(tx,c)
    const assignment = c.role==='OWNER' ? {} : {assignments:{some:{...effective(localDay!),
      employee:c.role==='EMPLOYEE'?{membershipId:c.membershipId}:{assignments:{some:{...effective(localDay!),workplace:{supervisors:{some:{membershipId:c.membershipId}}}}}}}}}
    const rows=await tx.workSchedule.findMany({where:{organisationId:c.organisationId,id,status:'ACTIVE',days:{some:{}},...assignment},
      include:{days:{orderBy:{dayOfWeek:'asc'}}}})
    return rows.map(({days,...schedule})=>{
      const workingDays=days.filter(d=>d.isWorkingDay).map(({dayOfWeek,startTime,endTime,endsNextDay,breakMinutes})=>({
        dayOfWeek,startTime:startTime.toISOString().slice(11,16),endTime:endTime.toISOString().slice(11,16),endsNextDay,breakMinutes,
      }))
      // Preserve the weekly summary for clients using the uniform-hours contract.
      const first=workingDays[0]
      return {...schedule,flexible:false,workingDays,days:workingDays.map(d=>d.dayOfWeek),
        startTime:first?.startTime ?? days[0].startTime.toISOString().slice(11,16),
        endTime:first?.endTime ?? days[0].endTime.toISOString().slice(11,16),
        breakMinutes:first?.breakMinutes ?? days[0].breakMinutes}
    })
  }
  async save(tx:Tx,c:Workspace,input:ScheduleInput,id?:string) {
    requireRole(c,'OWNER')
    const overrides=new Map(input.dayOverrides?.map(day=>[day.dayOfWeek,day]))
    if ([...overrides.keys()].some(day=>!input.days.includes(day))) throw new BadRequestException()
    const days=input.days.map(dayOfWeek=>{
      const hours=overrides.get(dayOfWeek) ?? input
      const startTime=new Date(`1970-01-01T${hours.startTime}:00Z`), endTime=new Date(`1970-01-01T${hours.endTime}:00Z`)
      const endsNextDay=endTime<=startTime
      if ((+endTime-+startTime)/60_000+(endsNextDay?1440:0)<=hours.breakMinutes) throw new BadRequestException()
      return {dayOfWeek,startTime,endTime,endsNextDay,breakMinutes:hours.breakMinutes}
    })
    const data={name:input.name,graceMinutes:input.graceMinutes}
    let s
    if (id) {
      await tx.$queryRaw`SELECT id FROM work_schedules WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid AND status='ACTIVE' FOR UPDATE`
      s = await tx.workSchedule.update({where:{id,organisationId:c.organisationId,status:'ACTIVE'},data:{...data,version:{increment:1}}})
    } else {
      s = await tx.workSchedule.create({data:{...data,organisationId:c.organisationId}})
    }
    await tx.scheduleDay.deleteMany({where:{organisationId:c.organisationId,scheduleId:s.id}})
    await tx.scheduleDay.createMany({data:days.map(day=>({...day,organisationId:c.organisationId,scheduleId:s.id}))})
    if (id) {
      await reconcileFutureShifts(tx, c.organisationId, { scheduleId: s.id, includeStartedToday: false })
      await generateShifts(tx, c.organisationId)
    }
    await audit(tx,c,'schedule.saved',s.id)
    return (await this.list(tx,c,s.id))[0]
  }
  async archive(tx:Tx,c:Workspace,id:string) {
    requireRole(c,'OWNER')
    if(await tx.scheduleAssignment.count({where:{organisationId:c.organisationId,scheduleId:id,OR:[{effectiveTo:null},{effectiveTo:{gte:await localDate(tx,c)}}]}})) throw new ConflictException()
    await tx.workSchedule.update({where:{id,organisationId:c.organisationId},data:{status:'ARCHIVED'}})
    await audit(tx,c,'schedule.archived',id)
  }
  @Interval(300_000)
  async generate() {
    await runExclusiveJob('shift-generation', async () => {
      const orgs=await this.db.$queryRaw<{id:string}[]>`SELECT ws_job_directory() AS id`
      await runTenantJobs('shift-generation', orgs.map(({id})=>id), id => this.db.$transaction(async tx=>{
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
        await generateShifts(tx,id)
      }))
    })
  }
}
@Controller('organisations/:org/schedules')
@UseGuards(SessionGuard)
@ApiCookieSession()
class SchedulesController {
  constructor(private tenants:Tenants,private schedules:Schedules) {}
  @Get() @ApiOrganisationPath() @ApiOperation({ summary: 'List schedules visible within the active organisation membership.' }) @ApiContractResponse(200, [ScheduleResponse], 'Schedules and their weekly work-day/time settings.')
  list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.list(tx,c)) }
  @Post() @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Create a work schedule (owner only).' }) @ApiContractResponse(201, ScheduleResponse, 'Created schedule.')
  create(@Actor() a:Identity,@Param('org') org:string,@Body() input:ScheduleInput) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.save(tx,c,input)) }
  @Put(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Replace a work schedule (owner only).' }) @ApiContractResponse(200, ScheduleResponse, 'Updated schedule.')
  update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:ScheduleInput) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.save(tx,c,input,id)) }
  @Delete(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Archive an unused schedule (owner only).' }) @ApiContractNoContent(200, 'Archives the schedule. The existing handler returns an empty 200 response.')
  archive(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.archive(tx,c,id)) }
}
@Module({controllers:[SchedulesController],providers:[Schedules],exports:[Schedules]})
export class SchedulesModule {}
