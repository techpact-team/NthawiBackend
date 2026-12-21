import { Body, Controller, Get, Global, HttpCode, Ip, Module, Patch, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common'
import { PassportModule } from '@nestjs/passport'
import type { Request, Response } from 'express'
import { IsOptional, IsString, Length, MaxLength } from 'class-validator'
import { AuthService, type Identity, safeUser } from './auth.service'
import { Database } from '../../database/database.module'
import { Actor, AdminOriginGuard, AdminSessionGuard, CookieStrategy, ordinaryCookie, SessionGuard } from './session.guard'
import { AdminActivateInput, AdminEnrolInput, AdminInviteTokenInput, AdminLoginInput, AdminResetPasswordInput, ConsumeToken, EmailInput, LoginInput, RegisterInput } from './dto'
import { AuthMail } from './mail'
import { PlatformAdminService } from './platform-admin.service'
import { RateLimit } from './rate-limit'
import { adminCookieOptions, sessionCookieOptions, sessionLifetimeMs } from './session-cookie'
import { ApiCookieAuth, ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiContractNoContent, ApiContractResponse, ApiCookieSession, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import {
  AuthDescriptionResponse,
  PlatformAdminActivatedResponse,
  PlatformAdminEnrolmentResponse,
  PlatformAdminInvitationPreviewResponse,
  SafeUserResponse,
} from '../../common/api-contract.dto'

class PasswordInput { @ApiProperty({ minLength: 1, maxLength: 128, format: 'password', writeOnly: true }) @IsString() @Length(1, 128) password!: string }
class ProfileInput {
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString() @Length(2, 120) fullName!: string
  @ApiPropertyOptional({ maxLength: 40 })
  @IsOptional() @IsString() @MaxLength(40) phone?: string
}

@Controller('auth')
class AuthController {
  constructor(private auth: AuthService, private limits: RateLimit, private db: Database) {}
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
  profile(@Actor() actor: Identity, @Body() body: ProfileInput) { return this.db.user.update({ where: { id: actor.userId }, data: body, select: safeUser }) }
  @Post('renew') @UseGuards(SessionGuard) @HttpCode(204) @ApiCookieSession() @ApiWriteRequestHeader()
  @ApiContractNoContent(204, 'Extend an active ordinary session for up to 12 hours, capped at 24 hours from login.')
  async renew(@Actor() actor: Identity, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const raw = ordinaryCookie(req)
    if (!raw) throw new UnauthorizedException()
    const expires = await this.auth.renew(actor)
    if (expires) res.cookie('ws_session', raw, { ...sessionCookieOptions(process.env.NODE_ENV === 'production'), expires })
  }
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
  constructor(
    private auth: AuthService,
    private admins: PlatformAdminService,
    private limits: RateLimit,
    private db: Database,
  ) {}
  private cookie() { return adminCookieOptions(process.env.NODE_ENV === 'production') }

  @Post('login') @HttpCode(200) @ApiWriteRequestHeader() @ApiContractResponse(200, SafeUserResponse, 'Password and unused authenticator code required. Sets ws_admin_session.', { rateLimited: true })
  async login(@Body() input: AdminLoginInput, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    await this.limits.check('admin-login-ip', ip, 30)
    await this.limits.check('admin-login-email', input.email, 10)
    try {
      const { identity, raw } = await this.auth.login(input, 'platform')
      const user = await this.me(identity)
      res.cookie('ws_admin_session', raw, { ...this.cookie(), maxAge: sessionLifetimeMs })
      return user
    } catch (error) {
      if (error instanceof UnauthorizedException) await this.db.platformAuthAudit.createMany({ data: { action: 'login_denied' } })
      throw error
    }
  }

  @Get('me') @UseGuards(AdminSessionGuard) @ApiCookieAuth('ws_admin_session') @ApiContractResponse(200, SafeUserResponse, 'Current verified platform administrator.')
  me(@Actor() a: Identity) { return this.db.user.findUniqueOrThrow({ where: { id: a.userId }, select: safeUser }) }

  @Post('logout') @HttpCode(204) @UseGuards(AdminSessionGuard) @ApiCookieAuth('ws_admin_session') @ApiWriteRequestHeader() @ApiContractNoContent(204, 'Revokes the platform session.')
  async logout(@Actor() a: Identity, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(a)
    res.clearCookie('ws_admin_session', this.cookie())
  }

  @Post('invitations/preview') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Preview a platform administrator invitation on the admin origin without consuming it.' }) @ApiContractResponse(200, PlatformAdminInvitationPreviewResponse, 'Safe invitation metadata for Super Admin onboarding.', { rateLimited: true })
  async previewInvitation(@Body() input: AdminInviteTokenInput, @Ip() ip: string) {
    await this.limits.check('admin-invite-preview', ip, 30)
    return this.admins.previewInvitation(input.token)
  }

  @Post('invitations/enrol') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Verify invitation token, establish or confirm password, and generate TOTP enrolment details.' }) @ApiContractResponse(200, PlatformAdminEnrolmentResponse, 'One-time TOTP enrolment URI and secret. Account remains unactivated until MFA confirmation.', { rateLimited: true })
  async enrolInvitation(@Body() input: AdminEnrolInput, @Ip() ip: string) {
    await this.limits.check('admin-invite-enrol', ip, 20)
    return this.admins.enrolInvitation(input)
  }

  @Post('invitations/activate') @HttpCode(200) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Confirm authenticator TOTP and activate the platform administrator account.' }) @ApiContractResponse(200, PlatformAdminActivatedResponse, 'Activated Super Admin account ready for login.', { rateLimited: true })
  async activateInvitation(@Body() input: AdminActivateInput, @Ip() ip: string) {
    await this.limits.check('admin-invite-activate', ip, 20)
    return this.admins.activateInvitation(input)
  }

  @Post('forgot-password') @HttpCode(202) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Request password recovery for an active platform administrator without disclosing account existence.' }) @ApiContractNoContent(202, 'Accepted if eligible; MFA verification remains required on reset.', { rateLimited: true })
  async recover(@Body() input: EmailInput, @Ip() ip: string) {
    await this.limits.check('admin-recover-ip', ip, 20)
    await this.limits.check('admin-recover-email', input.email, 5)
    await this.auth.recoverPlatform(input.email)
  }

  @Post('reset-password') @HttpCode(204) @ApiWriteRequestHeader() @ApiOperation({ summary: 'Complete platform administrator password recovery using both the reset token and a valid unused TOTP code.' }) @ApiContractNoContent(204, 'Resets password after MFA verification and revokes all active sessions.', { rateLimited: true })
  async reset(@Body() input: AdminResetPasswordInput, @Ip() ip: string) {
    await this.limits.check('admin-reset-ip', ip, 20)
    await this.auth.resetPlatform(input)
  }
}

@Global()
@Module({
  imports: [PassportModule],
  providers: [AuthService, CookieStrategy, AuthMail, PlatformAdminService, SessionGuard, AdminSessionGuard, AdminOriginGuard, RateLimit],
  controllers: [AuthController, PlatformAuthController],
  exports: [AuthService, SessionGuard, AdminSessionGuard, AdminOriginGuard, AuthMail, PlatformAdminService, RateLimit],
})
export class AuthModule {}
