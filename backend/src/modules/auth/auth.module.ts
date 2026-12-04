import { Body, Controller, Get, Global, HttpCode, Ip, Module, Patch, Post, Res, UseGuards } from '@nestjs/common'
import { PassportModule } from '@nestjs/passport'
import type { Response } from 'express'
import { IsOptional, IsString, Length, MaxLength } from 'class-validator'
import { AuthService, type Identity, safeUser } from './auth.service'
import { Database } from '../../database/database.module'
import { Actor, AdminOriginGuard, AdminSessionGuard, CookieStrategy, SessionGuard } from './session.guard'
import { AdminLoginInput, ConsumeToken, EmailInput, LoginInput, RegisterInput } from './dto'
import { AuthMail } from './mail'
import { RateLimit } from './rate-limit'
import { adminCookieOptions, sessionCookieOptions, sessionLifetimeMs } from './session-cookie'
import { ApiCookieAuth, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { UnauthorizedException } from '@nestjs/common'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { AuthDescriptionResponse, SafeUserResponse } from '../../common/api-contract.dto'

class PasswordInput { @ApiProperty({ minLength: 1, maxLength: 128, format: 'password', writeOnly: true }) @IsString() @Length(1, 128) password!: string }
class ProfileInput {
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString() @Length(2,120) fullName!:string
  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional() @IsString() @MaxLength(40) phone?:string
}
@Controller('auth')
class AuthController {
  constructor(private auth: AuthService, private limits: RateLimit,private db:Database) {}
  @Post('register') @HttpCode(202) @ApiWriteRequestHeader() @ApiContractNoContent(202, 'Registration is accepted; activation instructions are sent if the account is eligible.', { rateLimited: true })
  async register(@Body() body: RegisterInput, @Ip() ip: string) {
    await this.limits.check('register', ip, 20)
    await this.auth.register(body)
  }
  @Post('login') @HttpCode(200) @ApiWriteRequestHeader() @ApiContractResponse(200, AuthDescriptionResponse, 'Ordinary session only; sets ws_session. platformAdmin is false.', { rateLimited: true })
  async login(@Body() body: LoginInput, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    await this.limits.check('login-ip', ip, 120)
    await this.limits.check('login-email', body.email, 15)
    const { raw, identity } = await this.auth.login(body)
    const description = await this.auth.describe(identity)
    res.cookie('ws_session', raw, { ...sessionCookieOptions(process.env.NODE_ENV === 'production'), maxAge: sessionLifetimeMs })
    return description
  }
  @Get('me') @UseGuards(SessionGuard) @ApiCookieSession() @ApiContractResponse(200, AuthDescriptionResponse, 'Current user, platform administrator flag and active organisation memberships.')
  me(@Actor() actor: Identity) { return this.auth.describe(actor) }
  @Patch('me') @UseGuards(SessionGuard) @ApiCookieSession() @ApiWriteRequestHeader() @ApiContractResponse(200, SafeUserResponse, 'Updated safe user profile.')
  profile(@Actor() actor:Identity,@Body() body:ProfileInput) {return this.db.user.update({where:{id:actor.userId},data:body,select:safeUser})}
  @Post('logout') @UseGuards(SessionGuard) @HttpCode(204) @ApiCookieSession() @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Revokes the current session and clears ws_session.')
  async logout(@Actor() actor: Identity, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(actor)
    res.clearCookie('ws_session', sessionCookieOptions(process.env.NODE_ENV === 'production'))
  }
  @Post('deactivate') @UseGuards(SessionGuard) @HttpCode(204) @ApiCookieSession() @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Deactivates the user and revokes all sessions.')
  deactivate(@Actor() actor: Identity, @Body() body: PasswordInput) { return this.auth.deactivate(actor, body.password) }
  @Post('forgot-password') @HttpCode(202) @ApiWriteRequestHeader() @ApiContractNoContent(202, 'Accepts the request without revealing whether the account exists.', { rateLimited: true })
  async recover(@Body() body: EmailInput, @Ip() ip: string) {
    await this.limits.check('recover', ip, 20)
    await this.limits.check('recover-email', body.email, 5)
    await this.auth.recover(body.email)
  }
  @Post('reset-password') @HttpCode(204) @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Consumes a reset token and changes the password; all active sessions are revoked.', { rateLimited: true })
  async reset(@Body() body: ConsumeToken, @Ip() ip: string) {
    await this.limits.check('reset', ip, 25)
    await this.auth.consume(body, 'RESET')
  }
  @Post('verify-email') @HttpCode(204) @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Consumes an activation token, activates the account and sets its password.', { rateLimited: true })
  async activate(@Body() body: ConsumeToken, @Ip() ip: string) {
    await this.limits.check('verify', ip, 25)
    await this.auth.consume(body, 'ACTIVATE')
  }
}
@Controller('platform/auth')
@UseGuards(AdminOriginGuard)
class PlatformAuthController {
  constructor(private auth:AuthService,private limits:RateLimit,private db:Database) {}
  private cookie() { return adminCookieOptions(process.env.NODE_ENV==='production') }
  @Post('login') @HttpCode(200) @ApiWriteRequestHeader() @ApiContractResponse(200, SafeUserResponse, 'Password and unused authenticator code required. Sets ws_admin_session.',{rateLimited:true})
  async login(@Body() input:AdminLoginInput,@Ip() ip:string,@Res({passthrough:true}) res:Response) {
    await this.limits.check('admin-login-ip',ip,30)
    await this.limits.check('admin-login-email',input.email,10)
    try {
      const {identity,raw}=await this.auth.login(input,'platform')
      const user=await this.me(identity)
      res.cookie('ws_admin_session',raw,{...this.cookie(),maxAge:sessionLifetimeMs})
      return user
    } catch(error) {
      if(error instanceof UnauthorizedException) await this.db.platformAuthAudit.createMany({data:{action:'login_denied'}})
      throw error
    }
  }
  @Get('me') @UseGuards(AdminSessionGuard) @ApiCookieAuth('ws_admin_session') @ApiContractResponse(200, SafeUserResponse,'Current verified platform administrator.')
  me(@Actor() a:Identity) {return this.db.user.findUniqueOrThrow({where:{id:a.userId},select:safeUser})}
  @Post('logout') @HttpCode(204) @UseGuards(AdminSessionGuard) @ApiCookieAuth('ws_admin_session') @ApiWriteRequestHeader() @ApiContractNoContent(204,'Revokes the platform session.')
  async logout(@Actor() a:Identity,@Res({passthrough:true}) res:Response) {
    await this.auth.logout(a)
    res.clearCookie('ws_admin_session',this.cookie())
  }
}
@Global()
@Module({ imports: [PassportModule], providers: [AuthService, CookieStrategy, AuthMail, SessionGuard, AdminSessionGuard,AdminOriginGuard, RateLimit],
  controllers: [AuthController,PlatformAuthController], exports: [AuthService,SessionGuard,AdminSessionGuard,AdminOriginGuard, AuthMail, RateLimit] })
export class AuthModule {}
