import { Body, Controller, Get, Global, HttpCode, Ip, Module, Patch, Post, Res, UseGuards } from '@nestjs/common'
import { PassportModule } from '@nestjs/passport'
import type { Response } from 'express'
import { IsOptional, IsString, Length, MaxLength } from 'class-validator'
import { AuthService, type Identity, safeUser } from './auth.service'
import { Database } from '../../database/database.module'
import { Actor, CookieStrategy, SessionGuard } from './session.guard'
import { ConsumeToken, EmailInput, LoginInput, RegisterInput } from './dto'
import { AuthMail } from './mail'
import { RateLimit } from './rate-limit'

class PasswordInput { @IsString() @Length(1, 128) password!: string }
class ProfileInput {
  @IsString() @Length(2,120) fullName!:string
  @IsOptional() @IsString() @MaxLength(40) phone?:string
}
@Controller('auth')
class AuthController {
  constructor(private auth: AuthService, private limits: RateLimit,private db:Database) {}
  @Post('register') @HttpCode(202)
  async register(@Body() body: RegisterInput, @Ip() ip: string) {
    await this.limits.check('register', ip, 20)
    await this.auth.register(body)
  }
  @Post('login') @HttpCode(200)
  async login(@Body() body: LoginInput, @Ip() ip: string, @Res({ passthrough: true }) res: Response) {
    await this.limits.check('login-ip', ip, 120)
    await this.limits.check('login-email', body.email, 15)
    const { raw, identity } = await this.auth.login(body)
    const description = await this.auth.describe(identity)
    res.cookie('ws_session', raw, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/api/v1', maxAge: 12 * 3600_000 })
    return description
  }
  @Get('me') @UseGuards(SessionGuard)
  me(@Actor() actor: Identity) { return this.auth.describe(actor) }
  @Patch('me') @UseGuards(SessionGuard)
  profile(@Actor() actor:Identity,@Body() body:ProfileInput) {return this.db.user.update({where:{id:actor.userId},data:body,select:safeUser})}
  @Post('logout') @UseGuards(SessionGuard) @HttpCode(204)
  async logout(@Actor() actor: Identity, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(actor)
    res.clearCookie('ws_session', { path: '/api/v1' })
  }
  @Post('deactivate') @UseGuards(SessionGuard) @HttpCode(204)
  deactivate(@Actor() actor: Identity, @Body() body: PasswordInput) { return this.auth.deactivate(actor, body.password) }
  @Post('forgot-password') @HttpCode(202)
  async recover(@Body() body: EmailInput, @Ip() ip: string) {
    await this.limits.check('recover', ip, 20)
    await this.limits.check('recover-email', body.email, 5)
    await this.auth.recover(body.email)
  }
  @Post('reset-password') @HttpCode(204)
  async reset(@Body() body: ConsumeToken, @Ip() ip: string) {
    await this.limits.check('reset', ip, 25)
    await this.auth.consume(body, 'RESET')
  }
  @Post('verify-email') @HttpCode(204)
  async activate(@Body() body: ConsumeToken, @Ip() ip: string) {
    await this.limits.check('verify', ip, 25)
    await this.auth.consume(body, 'ACTIVATE')
  }
}
@Global()
@Module({ imports: [PassportModule], providers: [AuthService, CookieStrategy, AuthMail, SessionGuard, RateLimit],
  controllers: [AuthController], exports: [SessionGuard, AuthMail, RateLimit] })
export class AuthModule {}
