import { ExecutionContext, Injectable, createParamDecorator } from '@nestjs/common'
import { AuthGuard, PassportStrategy } from '@nestjs/passport'
import { Strategy } from 'passport-custom'
import { Request } from 'express'
import { AuthService, Identity } from './auth.service'

@Injectable()
export class CookieStrategy extends PassportStrategy(Strategy, 'opaque-session') {
  constructor(private auth: AuthService) { super() }
  validate(req: Request) {
    const raw = /(?:^|;\s*)ws_session=([A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
    return raw ? this.auth.authenticate(raw) : false
  }
}
@Injectable()
export class SessionGuard extends AuthGuard('opaque-session') {}
export const Actor = createParamDecorator((_data: unknown, ctx: ExecutionContext): Identity => ctx.switchToHttp().getRequest().user)
