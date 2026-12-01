import { Body, Controller, Get, Module, Param, Patch, Post, UseGuards } from '@nestjs/common'
import { IsEmail, IsIn, IsOptional, IsString, IsTimeZone, Length, MaxLength } from 'class-validator'
import { workspaceDetail } from './onboarding'
import { Database } from '../../database/database.module'
import { audit, requireRole, Tenants } from '../../database/tenant'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'
import { ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { AuditLogResponse, MembershipResponse, OrganisationResponse, PlanResponse, WorkspaceDetailResponse } from '../../common/api-contract.dto'

class CreateOrg { @ApiProperty({ minLength: 2, maxLength: 120 }) @IsString() @Length(2,120) name!: string }
class EditOrg {
  @ApiPropertyOptional({ maxLength: 120 })
  @IsOptional() @IsString() @MaxLength(120) industry?:string
  @ApiPropertyOptional({ minLength: 2, maxLength: 120 })
  @IsOptional() @IsString() @Length(2,120) name?: string
  @ApiPropertyOptional({ format: 'email' })
  @IsOptional() @IsEmail() contactEmail?: string
  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional() @IsString() @MaxLength(40) contactPhone?: string
  @ApiPropertyOptional({ format: 'iana-timezone' })
  @IsOptional() @IsTimeZone() timezone?: string
}
class StepInput { @ApiProperty({ enum: ['organisation','workplace','hours','employees','qr','done'] }) @IsIn(['organisation','workplace','hours','employees','qr','done']) step!:string }
@Controller('organisations')
@UseGuards(SessionGuard)
@ApiCookieSession()
class OrganisationsController {
  constructor(private tenants: Tenants) {}
  @Get() @ApiOperation({ summary: 'List the signed-in user’s active organisation memberships.' }) @ApiContractResponse(200, [MembershipResponse], 'Memberships visible to the current user.')
  list(@Actor() actor: Identity) { return this.tenants.list(actor.userId) }
  @Post() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Create an organisation.' }) @ApiContractResponse(201, OrganisationResponse, 'The created organisation.')
  create(@Actor() actor: Identity, @Body() body: CreateOrg) { return this.tenants.create(actor.userId, body.name) }
  @Get([':org',':org/onboarding']) @ApiOrganisationPath() @ApiOperation({ summary: 'Read organisation setup and settings.' }) @ApiContractResponse(200, WorkspaceDetailResponse, 'The organisation and current onboarding step.')
  detail(@Actor() actor: Identity, @Param('org') org: string) {
    return this.tenants.run(actor.userId, org, (tx,c) => workspaceDetail(tx,c))
  }
  @Patch(':org/onboarding') @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Persist the onboarding step; done requires a workplace, schedule and employee.' }) @ApiContractResponse(200, WorkspaceDetailResponse, 'Updated organisation setup state.')
  advance(@Actor() actor:Identity,@Param('org') org:string,@Body() body:StepInput) {
    return this.tenants.run(actor.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      return workspaceDetail(tx,c,body.step==='done')
    })
  }
  @Patch(':org') @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Update organisation details (owner only).' }) @ApiContractResponse(200, WorkspaceDetailResponse, 'Updated organisation details.')
  edit(@Actor() actor: Identity, @Param('org') org: string, @Body() body: EditOrg) {
    return this.tenants.run(actor.userId, org, async (tx,c) => {
      requireRole(c,'OWNER')
      const {industry,...fields}=body
      await tx.organisation.update({ where: {id:c.organisationId}, data:{...fields,businessType:industry} })
      await audit(tx,c,'organisation.updated',c.organisationId)
      return workspaceDetail(tx,c)
    })
  }
  @Get(':org/audit-logs') @ApiOrganisationPath() @ApiOperation({ summary: 'Read the latest 100 organisation audit events (owner only).' }) @ApiContractResponse(200, [AuditLogResponse], 'Newest audit records first; capped at 100.')
  logs(@Actor() actor: Identity, @Param('org') org: string) {
    return this.tenants.run(actor.userId, org, async (tx,c) => {
      requireRole(c,'OWNER')
      return tx.auditLog.findMany({ where: { organisationId: c.organisationId }, orderBy: { createdAt: 'desc' }, take: 100 })
    })
  }
}
@Controller('plans')
class PlansController {
  constructor(private db: Database) {}
  @Get() @ApiOperation({ summary: 'List active subscription plans.' }) @ApiContractResponse(200, [PlanResponse], 'Active plans ordered by employee allowance.')
  async plans() {
    const rows = await this.db.subscriptionPlan.findMany({ where: { status:'ACTIVE' }, orderBy: { employeeLimit:'asc' } })
    return rows.map((p,i) => ({ id:p.name.toLowerCase(), name:p.name, maxEmployees:p.employeeLimit,
      minEmployees: i ? (rows[i-1].employeeLimit ?? 0) + 1 : 1, monthlyPrice:p.priceMinor === null ? null : p.priceMinor / 100 }))
  }
}
@Module({ controllers: [OrganisationsController, PlansController] })
export class OrganisationsModule {}
