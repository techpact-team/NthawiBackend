import { Body, Controller, Get, HttpCode, Ip, Module, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, UseGuards } from '@nestjs/common'
import { Tenants } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { RateLimit } from '../auth/rate-limit'
import { Employees } from './employees.service'
import { Invitations } from './invitations.service'
import { Workplaces } from './workplaces.service'
import { AcceptInvite, EmployeeInput, InviteToken, StatusInput, WorkplaceInput } from './workforce.dto'

@Controller('organisations/:org/workplaces')
@UseGuards(SessionGuard)
class WorkplaceController {
  constructor(private tenants:Tenants,private sites:Workplaces) {}
  @Get() list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.sites.list(tx,c)) }
  @Get(':id') async detail(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    const [w]=await this.tenants.run(a.userId,org,(tx,c)=>this.sites.list(tx,c,id))
    if (!w) throw new NotFoundException()
    return w
  }
  @Post() create(@Actor() a:Identity,@Param('org') org:string,@Body() input:WorkplaceInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.save(tx,c,input))
  }
  @Put(':id') update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:WorkplaceInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.save(tx,c,input,id))
  }
  @Post(':id/credentials/:kind') rotate(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Param('kind') kind:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.sites.rotate(tx,c,id,kind))
  }
}
@Controller('organisations/:org/employees')
@UseGuards(SessionGuard)
class EmployeeController {
  constructor(private tenants:Tenants,private employees:Employees) {}
  @Get() list(@Actor() a:Identity,@Param('org') org:string) { return this.tenants.run(a.userId,org,(tx,c)=>this.employees.list(tx,c)) }
  @Get(':id') async detail(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    const [e]=await this.tenants.run(a.userId,org,(tx,c)=>this.employees.list(tx,c,id))
    if (!e) throw new NotFoundException()
    return e
  }
  @Post() create(@Actor() a:Identity,@Param('org') org:string,@Body() input:EmployeeInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.save(tx,c,input))
  }
  @Put(':id') update(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:EmployeeInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.save(tx,c,input,id))
  }
  @Patch(':id/status') status(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string,@Body() input:StatusInput) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.setActive(tx,c,id,input.active))
  }
  @Post(':id/invitation') @HttpCode(204)
  invite(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.invite(tx,c,id,false))
  }
  @Post(':id/activation-link')
  share(@Actor() a:Identity,@Param('org') org:string,@Param('id',ParseUUIDPipe) id:string) {
    return this.tenants.run(a.userId,org,(tx,c)=>this.employees.invite(tx,c,id,true))
  }
}
@Controller('auth')
class InvitationController {
  constructor(private invitations:Invitations,private limits:RateLimit) {}
  @Post('invitation') @HttpCode(200)
  async preview(@Body() body:InviteToken,@Ip() ip:string) {
    await this.limits.check('invitation-preview',ip,60)
    return this.invitations.redeem(body.token)
  }
  @Post('accept-invitation') @HttpCode(204)
  async accept(@Body() body:AcceptInvite,@Ip() ip:string) {
    await this.limits.check('invitation-accept',ip,25)
    await this.invitations.redeem(body.token,body.password)
  }
}
@Module({controllers:[WorkplaceController,EmployeeController,InvitationController],providers:[Employees,Workplaces,Invitations],
  exports:[Employees,Workplaces]})
export class WorkforceModule {}
