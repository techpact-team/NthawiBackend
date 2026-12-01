import { ArgumentsHost, Catch, ExceptionFilter, HttpException, ValidationPipe } from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { randomUUID } from 'node:crypto'
import express, { NextFunction, Request, Response } from 'express'
import helmet from 'helmet'
import pino from 'pino'
import { AppModule } from './app.module'
import { Prisma } from '@prisma/client'
import * as Sentry from '@sentry/node'
import { environment } from './config/environment'

export const log = pino()
const messages: Record<number, [string, string]> = {
  400: ['INVALID_INPUT', 'Check the supplied information.'],
  401: ['UNAUTHENTICATED', 'Sign in to continue.'],
  403: ['FORBIDDEN', 'Access is restricted.'],
  404: ['NOT_FOUND', 'This resource was not found.'],
  409: ['CONFLICT', 'This operation conflicts with the current record.'],
  413: ['TOO_LARGE', 'The request is too large.'],
  429: ['RATE_LIMITED', 'Too many attempts. Try again later.'],
  503: ['UNAVAILABLE', 'The service is temporarily unavailable.'],
}

function fail(res: Response, status: number) {
  const [code, message] = messages[status] ?? ['SERVER_ERROR', 'The request could not be completed.']
  res.status(status).json({ success: false, error: { code, message }, message })
}

@Catch()
class SafeErrors implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    let status = exception instanceof HttpException ? exception.getStatus() : 500
    if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      if (exception.code === 'P2025') status = 404
      if (['P2002','P2003','P2034'].includes(exception.code)) status = 409
    }
    if(status>=500 && process.env.SENTRY_DSN) Sentry.captureMessage('API request failed',{level:'error',tags:{status:String(status)}})
    fail(host.switchToHttp().getResponse<Response>(), status)
  }
}

export async function createApp() {
  const config = environment()
  if(process.env.SENTRY_DSN) Sentry.init({dsn:process.env.SENTRY_DSN,defaultIntegrations:false,sendDefaultPii:false,
    maxBreadcrumbs:0,tracesSampleRate:0,beforeSend:event=>({type:event.type,event_id:event.event_id,timestamp:event.timestamp,level:'error',
      message:'API request failed',tags:{status:event.tags?.status}})})
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false, abortOnError: false })
  app.setGlobalPrefix('api/v1')
  app.enableShutdownHooks()
  app.use(helmet())
  app.enableCors({ origin: [config.origin], credentials: true })
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID()
    const start = performance.now()
    res.set({ 'X-Request-Id': id, 'Cache-Control': 'no-store' })
    res.once('finish', () => log.info({
      requestId: id, method: req.method, route: req.route?.path ?? 'unmatched',
      status: res.statusCode, durationMs: Math.round(performance.now() - start),
    }))
    const hasRequestHeader = req.headers['x-nthawi-request'] === '1' || req.headers['x-worksure-request'] === '1'
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (req.headers.origin !== config.origin || !hasRequestHeader)) {
      return fail(res, 403)
    }
    next()
  })
  app.use(express.json({ limit: '32kb' }))
  app.use((err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (err) return fail(res, err.status === 413 ? 413 : 400)
    next()
  })
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
  app.useGlobalFilters(new SafeErrors())
  if (!config.production) {
    const spec = new DocumentBuilder().setTitle('Nthawi API').setVersion('1')
      .setDescription('Nthawi API v1. Protected operations use the HTTP-only ws_session cookie and are scoped to the caller’s active organisation membership. Platform administration requires a session created with a valid single-use TOTP code. Every write request must include X-Nthawi-Request: 1 (the legacy X-WorkSure-Request: 1 is also accepted); writes are additionally checked against APP_ORIGIN.')
      .addCookieAuth('ws_session', { type: 'apiKey', in: 'cookie', name: 'ws_session', description: 'Opaque HTTP-only session cookie; set by POST /api/v1/auth/login.' }, 'ws_session')
      .build()
    SwaggerModule.setup('api/v1/docs', app, SwaggerModule.createDocument(app, spec))
  }
  return app
}
