import { CanActivate, ExecutionContext, Injectable, UnauthorizedException, createParamDecorator } from '@nestjs/common'
import { AuthGuard, PassportStrategy } from '@nestjs/passport'
import { Strategy } from 'passport-custom'
import { Request } from 'express'
import { AuthService, Identity } from './auth.service'

export function ordinaryCookie(req: Request) {
  return /(?:^|;\s*)ws_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
}

@Injectable()
export class CookieStrategy extends PassportStrategy(Strategy, 'opaque-session') {
  constructor(private auth: AuthService) { super() }
  validate(req: Request) {
    const raw = ordinaryCookie(req)
    return raw ? this.auth.authenticate(raw) : false
  }
}
@Injectable()
export class SessionGuard extends AuthGuard('opaque-session') {}

@Injectable()
export class AdminOriginGuard implements CanActivate {
  canActivate(ctx:ExecutionContext) {
    return !!process.env.ADMIN_ORIGIN && ctx.switchToHttp().getRequest<Request>().headers.origin === process.env.ADMIN_ORIGIN
  }
}
@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(private auth:AuthService) {}
  async canActivate(ctx:ExecutionContext) {
    const req=ctx.switchToHttp().getRequest<Request>()
    const raw=/(?:^|;\s*)ws_admin_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
    if (!raw) throw new UnauthorizedException()
    req.user=await this.auth.authenticate(raw,'platform')
    return true
  }
}
export const Actor = createParamDecorator((_data: unknown, ctx: ExecutionContext): Identity => ctx.switchToHttp().getRequest().user)
