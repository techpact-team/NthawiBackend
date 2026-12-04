import { CallHandler, ExecutionContext, ForbiddenException, HttpException, Injectable, NestInterceptor } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { catchError } from 'rxjs'
import type { Request } from 'express'
import { ApiError } from '../../common/api-error'
import { log } from '../../common/diagnostics'
import { digest } from '../../common/secrets'
import { audit, Tenants } from '../../database/tenant'
import { Database } from '../../database/database.module'
import type { Identity } from '../auth/auth.service'

// A rejected operation rolls back. Record the denial in a separate transaction
// with the same tenant checks; never put supplied codes, assertions or payloads in logs.
@Injectable()
export class SecurityAuditInterceptor implements NestInterceptor {
  constructor(private tenants:Tenants,private db:Database) {}
  intercept(context:ExecutionContext,next:CallHandler) {
    const req=context.switchToHttp().getRequest<Request & {user:Identity}>()
    return next.handle().pipe(catchError(async(error:unknown)=>{
      const missing=error instanceof Prisma.PrismaClientKnownRequestError && error.code==='P2025'
      const status=error instanceof HttpException ? error.getStatus() : missing ? 404 : 500
      if ([400,403,404,409,429].includes(status)) {
        const org=String(req.params.org), operation=context.getHandler().name
        const code=error instanceof ApiError ? error.code : status===429 ? 'RATE_LIMITED' : 'ACCESS_DENIED'
        try {
          await this.tenants.run(req.user.userId,org,async(tx,c)=>{
            const employee=await tx.employee.findFirst({where:{organisationId:c.organisationId,membershipId:c.membershipId},select:{id:true}})
            await audit(tx,c,`credential.denied.${operation}.${code}`,employee?.id ?? c.membershipId)
          })
        } catch (auditError) {
          if (!(auditError instanceof ForbiddenException)) throw auditError
          await this.db.$executeRaw`SELECT record_credential_access_denial(${req.user.sessionId}::uuid,${org})`
          log.warn({event:'credential.workspace_access_denied',actorUserId:req.user.userId,workspaceDigest:digest(org),operation})
        }
      }
      throw error
    }))
  }
}
