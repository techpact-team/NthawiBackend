import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Injectable, Module, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common'
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, Equals, IsArray, IsInt, IsOptional, IsString, Length, Matches, Max, Min } from 'class-validator'
import { Interval } from '@nestjs/schedule'
import { audit, requireRole, Tenants, Tx, Workspace } from '../../database/tenant'
import { Database } from '../../database/database.module'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { effective, localDate } from '../workforce/workforcescope'
import { generateShifts } from './shifts'

class ScheduleInput {
  @IsString() @Length(1,120) name!: string
  @IsArray() @ArrayUnique() @ArrayMinSize(1) @ArrayMaxSize(7) @IsInt({each:true}) @Min(0,{each:true}) @Max(6,{each:true}) days!:number[]
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!:string
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime!:string
  @IsInt() @Min(0) @Max(240) graceMinutes!:number
  @IsInt() @Min(0) @Max(240) breakMinutes!:number
  @IsOptional() @Equals(false) flexible?:boolean
}
@Injectable()
export class Schedules {
  constructor(private db:Database) {}
  async list(tx:Tx,c:Workspace,id?:string) {
    const assignment = c.role==='OWNER' ? {} : {assignments:{some:{...effective(await localDate(tx,c)),
      employee:c.role==='EMPLOYEE'?{membershipId:c.membershipId}:{assignments:{some:{...effective(await localDate(tx,c)),workplace:{supervisors:{some:{membershipId:c.membershipId}}}}}}}}}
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
    const orgs=await this.db.$queryRaw<{id:string}[]>`SELECT ws_job_directory() AS id`
    for (const {id} of orgs) await this.db.$transaction(async tx=>{
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
      await generateShifts(tx,id)
    })
  }
}
@Controller('organisations/:org/schedules')
@UseGuards(SessionGuard)
class SchedulesController {
  constructor(private tenants:Tenants,private schedules:Schedules) {}
  @Get() list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.list(tx,c)) }
  @Post() create(@Actor() a:Identity,@Param('org') org:string,@Body() input:ScheduleInput) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.save(tx,c,input)) }
  @Put(':id') update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:ScheduleInput) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.save(tx,c,input,id)) }
  @Delete(':id') archive(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.schedules.archive(tx,c,id)) }
}
@Module({controllers:[SchedulesController],providers:[Schedules],exports:[Schedules]})
export class SchedulesModule {}
