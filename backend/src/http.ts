import { ArgumentsHost, Catch, ExceptionFilter, HttpException, ValidationPipe } from '@nestjs/common'
import type { CorsOptionsDelegate } from '@nestjs/common/interfaces/external/cors-options.interface'
import { NestFactory } from '@nestjs/core'
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger'
import { randomUUID } from 'node:crypto'
import express, { NextFunction, Request, Response } from 'express'
import helmet from 'helmet'
import { AppModule } from './app.module'
import { Prisma } from '@prisma/client'
import * as Sentry from '@sentry/node'
import { environment } from './config/environment'
import { trustedProxy } from './config/trusted-proxy'
import { log } from './common/diagnostics'
import { ApiError } from './common/api-error'
export { log } from './common/diagnostics'

const messages: Record<number, [string, string]> = {
  400: ['INVALID_INPUT', 'Check the supplied information.'],
  401: ['UNAUTHENTICATED', 'Sign in to continue.'],
  403: ['FORBIDDEN', 'Access is restricted.'],
  404: ['NOT_FOUND', 'This resource was not found.'],
  408: ['REQUEST_TIMEOUT', 'The request timed out. Check its receipt before retrying.'],
  504: ['REQUEST_TIMEOUT', 'The request timed out. Check its receipt before retrying.'],
  409: ['CONFLICT', 'This operation conflicts with the current record.'],
  413: ['TOO_LARGE', 'The request is too large.'],
  429: ['RATE_LIMITED', 'Too many attempts. Try again later.'],
  503: ['UNAVAILABLE', 'The service is temporarily unavailable.'],
}

function fail(res: Response, status: number, error?: ApiError) {
  const [code, message] = error ? [error.code,error.message] : messages[status] ?? ['SERVER_ERROR', 'The request could not be completed.']
  res.status(status).json({ success: false, error: { code, message }, message,requestId:res.getHeader('X-Request-Id') })
}

export function safeHttpStatus(exception: unknown) {
  let status = exception instanceof HttpException ? exception.getStatus() : 500
  if (exception instanceof Prisma.PrismaClientKnownRequestError) {
    if (exception.code === 'P2025') status = 404
    if (['P2002','P2003','P2034'].includes(exception.code)) status = 409
    if (exception.code === 'P2028') status = 504
    if (['P1000','P1001','P1002','P1003','P1008','P1017','P2024'].includes(exception.code)) status = 503
  }
  if (exception instanceof Prisma.PrismaClientInitializationError || exception instanceof Prisma.PrismaClientRustPanicError) status = 503
  return status
}

@Catch()
class SafeErrors implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost) {
    const status = safeHttpStatus(exception)
    const domainError = exception instanceof ApiError ? exception :
      exception instanceof Prisma.PrismaClientKnownRequestError && exception.code === 'P2034'
        ? new ApiError('CONCURRENT_UPDATE') : undefined
    if (status === 409) {
      const req = host.switchToHttp().getRequest<Request & { requestId?: string }>()
      log.warn({ event: 'api.conflict', requestId: req.requestId,
        code: domainError?.code ?? (exception instanceof Prisma.PrismaClientKnownRequestError ? exception.code : 'CONFLICT') })
    }
    if (status >= 500) {
      const req = host.switchToHttp().getRequest<Request & { requestId?: string }>()
      log.error({ event: 'api.request_failed', requestId: req.requestId, status,
        errorType: exception instanceof Error ? exception.name : typeof exception })
      if (process.env.SENTRY_DSN) Sentry.captureMessage('API request failed', { level: 'error', tags: { status: String(status) } })
    }
    fail(host.switchToHttp().getResponse<Response>(), status, domainError)
  }
}

export function apiSpec() {
  return new DocumentBuilder().setTitle('Nthawi API').setVersion('1')
    .setDescription('Ordinary requests use APP_ORIGIN and ws_session. Platform routes require ADMIN_ORIGIN and a separate password + TOTP session. Writes require X-Nthawi-Request: 1 (legacy X-WorkSure-Request: 1 also accepted).')
    .addCookieAuth('ws_session',{type:'apiKey',in:'cookie'},'ws_session')
    .addCookieAuth('ws_admin_session',{type:'apiKey',in:'cookie'},'ws_admin_session').build()
}
export async function createApp() {
  const config = environment()
  if(process.env.SENTRY_DSN) Sentry.init({dsn:process.env.SENTRY_DSN,defaultIntegrations:false,sendDefaultPii:false,
    maxBreadcrumbs:0,tracesSampleRate:0,beforeSend:event=>({type:event.type,event_id:event.event_id,timestamp:event.timestamp,level:'error',
      message:'API request failed',tags:{status:event.tags?.status}})})
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: false, abortOnError: false })
  app.setGlobalPrefix('api/v1')
  app.enableShutdownHooks()
  app.getHttpAdapter().getInstance().set('trust proxy', trustedProxy(process.env.TRUSTED_PROXY_IPS))
  app.use(helmet())
  const allowedOrigin=(req:Request)=>/^\/api\/v1\/platform(?:\/|$)/i.test(req.path) ? config.adminOrigin : config.origin
  const cors:CorsOptionsDelegate<Request>=(req,callback)=>callback(null,{origin:allowedOrigin(req) ?? false,credentials:true,exposedHeaders:['X-Request-Id']})
  app.enableCors(cors)
  app.use((req: Request, res: Response, next: NextFunction) => {
    const id = randomUUID()
    const start = performance.now()
    ;(req as Request & { requestId?: string }).requestId = id
    res.set({ 'X-Request-Id': id, 'Cache-Control': 'no-store' })
    res.once('finish', () => log.info({
      requestId: id, method: req.method, route: req.route?.path ?? 'unmatched',
      status: res.statusCode, durationMs: Math.round(performance.now() - start),
    }))
    const hasRequestHeader = req.headers['x-nthawi-request'] === '1' || req.headers['x-worksure-request'] === '1'
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (!req.headers.origin || req.headers.origin !== allowedOrigin(req) || !hasRequestHeader)) {
      return fail(res, 403)
    }
    next()
  })
  app.use(express.json({ limit: '32kb' }))
  app.use((err: { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (err) return fail(res, err.status === 413 || err.status === 408 ? err.status : 400)
    next()
  })
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
  app.useGlobalFilters(new SafeErrors())
  if (!config.production) {
    SwaggerModule.setup('api/v1/docs', app, SwaggerModule.createDocument(app, apiSpec()))
  }
  return app
}
