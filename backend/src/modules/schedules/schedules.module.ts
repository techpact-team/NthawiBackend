import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common'
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator'
import { Interval } from '@nestjs/schedule'
import { audit, requireRole, Tenants, Tx, Workspace } from '../../database/tenant'
import { Database } from '../../database/database.module'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { effective, localDate } from '../workforce/workforcescope'
import { generateShifts } from './shifts'
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { ScheduleResponse } from '../../common/api-contract.dto'
import { runExclusiveJob, runTenantJobs } from '../../common/diagnostics'

class ScheduleInput {
  @ApiProperty({ minLength: 1, maxLength: 120 })
  @IsString() @Length(1,120) name!: string
  @ApiProperty({ type: [Number], minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 0, maximum: 6 }, example: [1,2,3,4,5] })
  @IsArray() @ArrayUnique() @ArrayMinSize(1) @ArrayMaxSize(7) @IsInt({each:true}) @Min(0,{each:true}) @Max(6,{each:true}) days!:number[]
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '08:00' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!:string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '17:00' })
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime!:string
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 })
  @IsInt() @Min(0) @Max(240) graceMinutes!:number
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 })
  @IsInt() @Min(0) @Max(240) breakMinutes!:number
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
    const rows=await tx.workSchedule.findMany({where:{organisationId:c.organisationId,id,status:'ACTIVE',...assignment},include:{days:{orderBy:{dayOfWeek:'asc'}}}})
    return rows.map(({days,...s})=>({...s,days:days.map(d=>d.dayOfWeek),flexible:false,startTime:days[0].startTime.toISOString().slice(11,16),
      endTime:days[0].endTime.toISOString().slice(11,16),breakMinutes:days[0].breakMinutes}))
  }
  async save(tx:Tx,c:Workspace,input:ScheduleInput,id?:string) {
    requireRole(c,'OWNER')
    const startTime=new Date(`1970-01-01T${input.startTime}:00Z`), endTime=new Date(`1970-01-01T${input.endTime}:00Z`)
    const endsNextDay=endTime<=startTime
    if ((endTime.getTime()-startTime.getTime())/60_000+(endsNextDay?1440:0)<=input.breakMinutes) throw new BadRequestException()
    const data={name:input.name,graceMinutes:input.graceMinutes}
    const s=id ? await tx.workSchedule.update({where:{id,organisationId:c.organisationId,status:'ACTIVE'},data:{...data,version:{increment:1}}})
      : await tx.workSchedule.create({data:{...data,organisationId:c.organisationId}})
    await tx.scheduleDay.deleteMany({where:{organisationId:c.organisationId,scheduleId:s.id}})
    await tx.scheduleDay.createMany({data:input.days.map(dayOfWeek=>({organisationId:c.organisationId,scheduleId:s.id,dayOfWeek,
      startTime,endTime,endsNextDay,breakMinutes:input.breakMinutes}))})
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
