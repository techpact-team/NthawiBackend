import { Body, Controller, Get, Module, Param, Patch, Post, UseGuards } from '@nestjs/common'
import { IsEmail, IsIn, IsOptional, IsString, IsTimeZone, Length, MaxLength } from 'class-validator'
import { workspaceDetail } from './onboarding'
import { Database } from '../../database/database.module'
import { audit, requireRole, Tenants } from '../../database/tenant'
import type { Identity } from '../auth/auth.service'
import { Actor, SessionGuard } from '../auth/session.guard'

class CreateOrg { @IsString() @Length(2,120) name!: string }
class EditOrg {
  @IsOptional() @IsString() @MaxLength(120) industry?:string
  @IsOptional() @IsString() @Length(2,120) name?: string
  @IsOptional() @IsEmail() contactEmail?: string
  @IsOptional() @IsString() @MaxLength(40) contactPhone?: string
  @IsOptional() @IsTimeZone() timezone?: string
}
class StepInput { @IsIn(['organisation','workplace','hours','employees','qr','done']) step!:string }
@Controller('organisations')
@UseGuards(SessionGuard)
class OrganisationsController {
  constructor(private tenants: Tenants) {}
  @Get() list(@Actor() actor: Identity) { return this.tenants.list(actor.userId) }
  @Post() create(@Actor() actor: Identity, @Body() body: CreateOrg) { return this.tenants.create(actor.userId, body.name) }
  @Get([':org',':org/onboarding']) detail(@Actor() actor: Identity, @Param('org') org: string) {
    return this.tenants.run(actor.userId, org, (tx,c) => workspaceDetail(tx,c))
  }
  @Patch(':org/onboarding') advance(@Actor() actor:Identity,@Param('org') org:string,@Body() body:StepInput) {
    return this.tenants.run(actor.userId,org,async(tx,c)=>{
      requireRole(c,'OWNER')
      return workspaceDetail(tx,c,body.step==='done')
    })
  }
  @Patch(':org') edit(@Actor() actor: Identity, @Param('org') org: string, @Body() body: EditOrg) {
    return this.tenants.run(actor.userId, org, async (tx,c) => {
      requireRole(c,'OWNER')
      const {industry,...fields}=body
      await tx.organisation.update({ where: {id:c.organisationId}, data:{...fields,businessType:industry} })
      await audit(tx,c,'organisation.updated',c.organisationId)
      return workspaceDetail(tx,c)
    })
  }
  @Get(':org/audit-logs') logs(@Actor() actor: Identity, @Param('org') org: string) {
    return this.tenants.run(actor.userId, org, async (tx,c) => {
      requireRole(c,'OWNER')
      return tx.auditLog.findMany({ where: { organisationId: c.organisationId }, orderBy: { createdAt: 'desc' }, take: 100 })
    })
  }
}
@Controller('plans')
class PlansController {
  constructor(private db: Database) {}
  @Get() async plans() {
    const rows = await this.db.subscriptionPlan.findMany({ where: { status:'ACTIVE' }, orderBy: { employeeLimit:'asc' } })
    return rows.map((p,i) => ({ id:p.name.toLowerCase(), name:p.name, maxEmployees:p.employeeLimit,
      minEmployees: i ? (rows[i-1].employeeLimit ?? 0) + 1 : 1, monthlyPrice:p.priceMinor === null ? null : p.priceMinor / 100 }))
  }
}
@Module({ controllers: [OrganisationsController, PlansController] })
export class OrganisationsModule {}
