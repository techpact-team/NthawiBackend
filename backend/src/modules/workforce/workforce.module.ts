import { Body, Controller, Delete, Get, HttpCode, Ip, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common'
import { requireRole, Tenants } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { RateLimit } from '../auth/rate-limit'
import { Employees } from './employees.service'
import { Invitations } from './invitations.service'
import { Workplaces } from './workplaces.service'
import { AcceptInvite, CreateWorkplaceInput, EmployeeInput, InviteToken, StatusInput, WorkplaceInput } from './workforce.dto'
import { IsString, Length } from 'class-validator'
import { ApiOperation, ApiProperty } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiCredentialKindPath, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { ActivationLinkResponse, EmployeeResponse, InvitationPreviewResponse, InvitationStatusResponse, WorkplaceResponse } from '../../common/api-contract.dto'

class RevealPinInput {
  @ApiProperty({ format: 'password', writeOnly: true }) @IsString() @Length(1, 128) password!: string
}
class RevealPinResponse {
  @ApiProperty({ type: 'string', nullable: true, description: 'Null for legacy hash-only PINs.' }) pin!: string | null
  @ApiProperty({ format: 'date-time' }) updatedAt!: Date
}

@Controller('organisations/:org/workplaces')
@UseGuards(SessionGuard)
@ApiCookieSession()
class WorkplaceController {
  constructor(private tenants:Tenants,private sites:Workplaces,private limits:RateLimit) {}
  @Get() @ApiOrganisationPath() @ApiOperation({ summary: 'List workplaces visible within the active organisation membership.' }) @ApiContractResponse(200, [WorkplaceResponse], 'Workplaces scoped by organisation and role.')
  list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.sites.list(tx,c)) }
  @Get(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Read one visible workplace.' }) @ApiContractResponse(200, WorkplaceResponse, 'Workplace details and owner-visible credentials.')
  async detail(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    const [w]=await this.tenants.run(a.userId,org,(tx,c)=>this.sites.list(tx,c,id))
    if (!w) throw new NotFoundException()
    return w
  }
  @Post() @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Create a workplace (owner only).' }) @ApiContractResponse(201, WorkplaceResponse, 'Created workplace; owner response includes newly issued QR token and PIN.')
  create(@Actor() a:Identity,@Param('org') org:string,@Body() input:CreateWorkplaceInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.save(tx,c,input))
  }
  @Put(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Replace workplace settings (owner only).' }) @ApiContractResponse(200, WorkplaceResponse, 'Updated workplace.')
  update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:WorkplaceInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.save(tx,c,input,id))
  }
  @Delete(':id') @HttpCode(204) @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader()
  @ApiContractNoContent(204, 'Remove a workplace and revoke its credentials while preserving recorded attendance. Owner only.')
  remove(@Actor() a: Identity, @Param('org') org: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.tenants.run(a.userId, org, (tx, c) => this.sites.remove(tx, c, id), { lockOrganisation: true })
  }
  @Post(':id/reveal-pin') @HttpCode(200) @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader()
  @ApiContractResponse(200, RevealPinResponse, 'Confirm the owner password to view the saved PIN.', { rateLimited: true })
  async reveal(@Actor() a: Identity, @Param('org') org: string, @Param('id', ParseUUIDPipe) id: string, @Body() input: RevealPinInput) {
    await this.limits.check('reveal-pin', a.userId, 10)
    return this.tenants.run(a.userId, org, (tx, c) => this.sites.revealPin(tx, c, id, input.password))
  }
  @Post(':id/credentials/:kind') @ApiOrganisationPath() @ApiUuidPath() @ApiCredentialKindPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Rotate the workplace QR token, PIN, or both (owner only).' }) @ApiContractResponse(201, WorkplaceResponse, 'Updated workplace and newly issued credentials. Store the returned values securely.')
  rotate(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Param('kind') kind:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.rotate(tx,c,id,kind))
  }
}
@Controller('organisations/:org/employees')
@UseGuards(SessionGuard)
@ApiCookieSession()
class EmployeeController {
  constructor(private tenants:Tenants,private employees:Employees,private invitations:Invitations) {}
  @Get() @ApiOrganisationPath() @ApiOperation({ summary: 'List employees visible to the current organisation role.' }) @ApiContractResponse(200, [EmployeeResponse], 'Employees; employees see only themselves and supervisors see assigned workplaces.')
  list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.employees.list(tx,c)) }
  @Get(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Read one visible employee.' }) @ApiContractResponse(200, EmployeeResponse, 'Employee profile and current workplace/schedule assignments.')
  async detail(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    const [e]=await this.tenants.run(a.userId,org,(tx,c)=>this.employees.list(tx,c,id))
    if (!e) throw new NotFoundException()
    return e
  }
  @Post() @ApiOrganisationPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Create an invited employee (owner only).' }) @ApiContractResponse(201, EmployeeResponse, 'Saved employee, assignments and attendance readiness. To start device setup during onboarding, issue a supervised code using the returned employee id. Creation and invitation do not depend on device setup succeeding.')
  create(@Actor() a:Identity,@Param('org') org:string,@Body() input:EmployeeInput) {
    // Employee creation can increment the organisation's employee-number sequence.
    // Acquire the write-compatible row lock before allowance() locks the subscription.
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.save(tx,c,input),{lockOrganisation:true})
  }
  @Put(':id') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Replace employee profile and assignments (owner only).' }) @ApiContractResponse(200, EmployeeResponse, 'Updated employee profile.')
  update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:EmployeeInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.save(tx,c,input,id))
  }
  @Patch(':id/status') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Activate or deactivate an employee (owner only).' }) @ApiContractResponse(200, EmployeeResponse, 'Updated employee status.')
  status(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:StatusInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.setActive(tx,c,id,input.active))
  }
  @Delete(':id') @HttpCode(204) @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiOperation({ summary: 'Permanently remove an employee, releasing their email association while preserving historical attendance and employeeCode reservations (owner only).' }) @ApiContractNoContent(204, 'Permanently removes personal identifiers and organisation access while preserving historical attendance and audit integrity.')
  remove(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.remove(tx,c,id))
  }
  @Get(':id/invitation') @ApiOrganisationPath() @ApiUuidPath() @ApiOperation({ summary: 'Read authoritative invitation and email delivery status for an employee (owner only).' }) @ApiContractResponse(200, InvitationStatusResponse, 'Invitation state, database-clock expiry, last sending attempt, sanitised failure information and whether resend is permitted.')
  invitationStatus(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>{ requireRole(c,'OWNER'); return this.invitations.status(tx,c,id) })
  }
  @Post(':id/invitation') @HttpCode(204) @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Issues and emails a 48-hour invitation (owner only). Replaces any pending invitation; preview and delivery retries do not consume it.')
  invite(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.invite(tx,c,id,false))
  }
  @Post(':id/activation-link') @ApiOrganisationPath() @ApiUuidPath() @ApiWriteRequestHeader() @ApiContractResponse(201, ActivationLinkResponse, 'Returns a 48-hour invitation link for the owner to share.')
  share(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.invite(tx,c,id,true))
  }
}
@Controller('auth')
class InvitationController {
  constructor(private invitations:Invitations,private limits:RateLimit) {}
  @Post('invitation') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Preview an invitation without accepting it.' }) @ApiContractResponse(200, InvitationPreviewResponse, 'Invitation identity and organisation details.', { rateLimited: true })
  async preview(@Body() body:InviteToken,@Ip() ip:string) {
    await this.limits.check('invitation-preview',ip,60)
    return this.invitations.redeem(body.token)
  }
  @Post('accept-invitation') @HttpCode(204) @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Accepts the invitation, links the membership and activates the employee.', { rateLimited: true })
  async accept(@Body() body:AcceptInvite,@Ip() ip:string) {
    await this.limits.check('invitation-accept',ip,25)
    await this.invitations.redeem(body.token,body.password)
  }
}
@Module({controllers:[WorkplaceController,EmployeeController,InvitationController],providers:[Employees,Workplaces,Invitations],
  exports:[Employees,Workplaces]})
export class WorkforceModule {}
