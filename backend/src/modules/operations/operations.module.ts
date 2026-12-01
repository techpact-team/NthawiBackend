import { Body, CanActivate, ConflictException, Controller, ExecutionContext, ForbiddenException, Get, HttpCode, Injectable, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, UseGuards } from '@nestjs/common'
import { IsArray, IsIn, IsISO8601, IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from 'class-validator'
import { Database } from '../../database/database.module'
import { audit, requireRole, Tenants, Tx } from '../../database/tenant'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { PaymentInput, payments, plan, requestPayment } from './billing'
import { Notifications } from './notifications'
import { ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { NotificationResponse, PaymentResponse, PlatformHealthResponse, PlatformOrganisationResponse, SubscriptionResponse } from '../../common/api-contract.dto'

class ReadInput { @ApiProperty({ oneOf: [{type:'array',items:{type:'string',format:'uuid'}},{type:'string',enum:['all']}], description: 'Use all to mark every current notification as read.' }) @ValidateIf(o=>o.ids!=='all') @IsArray() @IsUUID('all',{each:true}) ids!:string[]|'all' }
class Manage {
  @ApiPropertyOptional({ enum: ['active','trial','suspended','cancelled'] })
  @IsOptional() @IsIn(['active','trial','suspended','cancelled']) status?:string
  @ApiPropertyOptional({ maxLength: 80 })
  @IsOptional() @IsString() @MaxLength(80) planId?:string
  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional() @IsISO8601() trialEndsAt?:string
}
class Settlement { @ApiProperty({ enum: ['confirmed','rejected'] }) @IsIn(['confirmed','rejected']) decision!:'confirmed'|'rejected' }
@Controller('organisations/:org')
@UseGuards(SessionGuard)
@ApiCookieSession()
class WorkspaceOperations {
  constructor(private tenants:Tenants) {}
  @Get('subscription') @ApiOrganisationPath() @ApiOperation({ summary: 'Read subscription state and employee usage (owner only).' }) @ApiContractResponse(200, SubscriptionResponse, 'Current subscription period and active employee count.')
  subscription(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      const s=await tx.subscription.findUniqueOrThrow({where:{organisationId:c.organisationId},include:{plan:true}})
      return {organisationId:c.organisationId,planId:s.plan.name.toLowerCase(),status:s.status==='TRIAL'?'trialing':s.status.toLowerCase(),
        trialEndsAt:s.trialEndsAt,currentPeriodEnd:s.periodEnd,activeEmployees:await tx.employee.count({where:{organisationId:c.organisationId,status:{not:'deactivated'}}})}
    })
  }
  @Get('payments') @ApiOrganisationPath() @ApiOperation({ summary: 'List manual payment submissions (owner only).' }) @ApiContractResponse(200, [PaymentResponse], 'Payment records ordered by submission time.')
  list(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{requireRole(c,'OWNER');return payments(tx,c.organisationId)})
  }
  @Post('payments') @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Submit a manual payment reference (owner only).' , description: 'This records a payment for review; it does not initiate a transfer.' }) @ApiContractResponse(201, PaymentResponse, 'Created or idempotently reused payment record in awaiting_confirmation state.')
  submit(@Actor() a:Identity,@Param('org') org:string,@Body() input:PaymentInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>requestPayment(tx,c,input))
  }
  @Get('notifications') @ApiOrganisationPath() @ApiOperation({ summary: 'List the current membership’s latest notifications.' }) @ApiContractResponse(200, [NotificationResponse], 'Newest notifications first, capped at 200.')
  notifications(@Actor() a:Identity,@Param('org') org:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>tx.notification.findMany({where:{organisationId:c.organisationId,membershipId:c.membershipId},orderBy:{createdAt:'desc'},take:200}))
  }
  @Post('notifications/read') @HttpCode(204) @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Mark notification IDs or all current notifications as read.' }) @ApiContractNoContent(204, 'Updates the current membership’s read timestamps.')
  mark(@Actor() a:Identity,@Param('org') org:string,@Body() body:ReadInput) {
    return this.tenants.run(a.userId,org,async(tx,c)=>{await tx.notification.updateMany({where:{organisationId:c.organisationId,
      membershipId:c.membershipId,readAt:null,id:body.ids==='all'?undefined:{in:body.ids}},data:{readAt:new Date()}})})
  }
}
@Injectable()
class AdminGuard implements CanActivate {
  canActivate(ctx:ExecutionContext) {return ctx.switchToHttp().getRequest().user?.platformAdmin===true}
}
@Injectable()
export class PlatformService {
  constructor(private db:Database) {}
  async directory(a:Identity) {
    if(!a.platformAdmin) throw new ForbiddenException()
    return this.db.$queryRaw<{id:string}[]>`SELECT ws_admin_directory(${a.sessionId}::uuid) AS id`
  }
  async scoped<T>(a:Identity,id:string,work:(tx:Tx)=>Promise<T>) {
    if(!a.platformAdmin) throw new ForbiddenException()
    return this.db.$transaction(async tx=>{
      const [ok]=await tx.$queryRaw<{allowed:boolean}[]>`SELECT EXISTS(SELECT FROM ws_admin_directory(${a.sessionId}::uuid) AS t(org) WHERE t.org=${id}::uuid) AS allowed`
      if(!ok.allowed) throw new ForbiddenException()
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${id},true)`
      return work(tx)
    })
  }
  async info(tx:Tx,id:string) {
    const org=await tx.organisation.findUniqueOrThrow({where:{id}})
    const s=await tx.subscription.findUniqueOrThrow({where:{organisationId:id},include:{plan:true}})
    return {id,name:org.name,slug:org.slug,contactEmail:org.contactEmail,registeredAt:org.createdAt,trialEndsAt:s.trialEndsAt,
      planId:s.plan.name.toLowerCase(),status:org.status==='ACTIVE' && s.status==='TRIAL'?'trial':org.status.toLowerCase(),
      employeeCount:await tx.employee.count({where:{organisationId:id,status:{not:'deactivated'}}})}
  }
  async change(a:Identity,id:string,input:Manage) {
    return this.scoped(a,id,async tx=>{
      await tx.$queryRaw`SELECT id FROM subscriptions WHERE organisation_id=${id}::uuid FOR UPDATE`
      const target=input.planId?await plan(tx,input.planId):null
      const before=await this.info(tx,id)
      if(target?.employeeLimit!=null && before.employeeCount>target.employeeLimit) throw new ConflictException()
      if(input.status) await tx.organisation.update({where:{id},data:{status:input.status==='trial'?'ACTIVE':input.status.toUpperCase()}})
      await tx.subscription.update({where:{organisationId:id},data:{
        ...(target && {planId:target.id,priceSnapshotMinor:target.priceMinor}),
        ...(input.trialEndsAt && {trialEndsAt:new Date(input.trialEndsAt)}),
        ...(input.status==='trial' && {status:'TRIAL'}),...(input.status==='cancelled' && {status:'CANCELLED'}),
        ...(input.status==='active' && {status:'ACTIVE'}),
      }})
      await audit(tx,{organisationId:id,userId:a.userId},'platform.subscription_updated',id)
      return this.info(tx,id)
    })
  }
  async settle(a:Identity,org:string,id:string,decision:'confirmed'|'rejected') {
    return this.scoped(a,org,async tx=>{
      await tx.$queryRaw`SELECT id FROM payment_records WHERE organisation_id=${org}::uuid AND id=${id}::uuid FOR UPDATE`
      const p=await tx.paymentRecord.findFirstOrThrow({where:{organisationId:org,id}})
      if(p.status!==decision) {
        if(p.status!=='awaiting_confirmation') throw new ConflictException()
        if(decision==='confirmed') {
          await tx.$queryRaw`SELECT id FROM subscriptions WHERE organisation_id=${org}::uuid FOR UPDATE`
          const target=await tx.subscriptionPlan.findUniqueOrThrow({where:{id:p.planId}})
          if(target.employeeLimit!==null && (await this.info(tx,org)).employeeCount>target.employeeLimit) throw new ConflictException()
          await tx.$executeRaw`UPDATE subscriptions SET plan_id=${p.planId}::uuid,status='ACTIVE',price_snapshot_minor=${p.amountMinor},period_start=now(),
            period_end=greatest(now(),coalesce(period_end,now()))+interval '1 month',updated_at=now() WHERE organisation_id=${org}::uuid AND id=${p.subscriptionId}::uuid`
        }
        await tx.paymentRecord.update({where:{id},data:{status:decision,confirmedBy:a.userId,reviewedAt:new Date()}})
        await audit(tx,{organisationId:org,userId:a.userId},`platform.payment_${decision}`,id)
      }
      return (await payments(tx,org)).find(r=>r.id===id)
    })
  }
}
@Controller('platform')
@UseGuards(SessionGuard,AdminGuard)
@ApiCookieSession('Requires an active platform administrator session established with a valid, single-use TOTP code during login.')
class PlatformController {
  constructor(private service:PlatformService,private db:Database) {}
  @Get('organisations') @ApiOperation({ summary: 'List organisations in the platform administrator’s live access directory.' }) @ApiContractResponse(200, [PlatformOrganisationResponse], 'Organisation metadata limited by the database administrator directory.')
  async orgs(@Actor() a:Identity) {
    return Promise.all((await this.service.directory(a)).map(({id})=>this.service.scoped(a,id,tx=>this.service.info(tx,id))))
  }
  @Patch('organisations/:id') @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Update an accessible organisation subscription (platform administrator MFA session required).' }) @ApiContractResponse(200, PlatformOrganisationResponse, 'Updated organisation and subscription metadata.')
  edit(@Actor() a:Identity,@Param('id',ParseUUIDPipe) id:string,@Body() input:Manage) {
    return this.service.change(a,id,input)
  }
  @Get('payments') @ApiOperation({ summary: 'List manual payment records for organisations in the administrator directory.' }) @ApiContractResponse(200, [PaymentResponse], 'Accessible organisation payment records.')
  async list(@Actor() a:Identity) {
    return (await Promise.all((await this.service.directory(a)).map(({id})=>this.service.scoped(a,id,tx=>payments(tx,id))))).flat()
  }
  @Post('payments/:id/review') @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Confirm or reject a pending manual payment (platform administrator MFA session required).' }) @ApiContractResponse(201, PaymentResponse, 'Reviewed payment record. Confirmation updates the organisation subscription; no payment transfer is initiated.')
  async review(@Actor() a:Identity,@Param('id',ParseUUIDPipe) id:string,@Body() input:Settlement) {
    for(const org of await this.service.directory(a)) {
      if(await this.service.scoped(a,org.id,tx=>tx.paymentRecord.count({where:{id,organisationId:org.id}})))
        return this.service.settle(a,org.id,id,input.decision)
    }
    throw new NotFoundException()
  }
  @Get('health') @ApiOperation({ summary: 'Read live platform API and database health (platform administrator MFA session required).' }) @ApiContractResponse(200, PlatformHealthResponse, 'Current health indicator response.')
  async health() {
    await this.db.ready()
    return {checkedAt:new Date(),services:[{id:'api',name:'Application API',state:'operational'},{id:'db',name:'Attendance database',state:'operational'}]}
  }
}
@Module({controllers:[WorkspaceOperations,PlatformController],providers:[AdminGuard,PlatformService,Notifications]})
export class OperationsModule {}
