import { ForbiddenException, Global, Injectable, Module } from '@nestjs/common'
import { Prisma } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { Database } from './database.module'

export type Tx = Prisma.TransactionClient
export interface Workspace {
  organisationId: string; userId: string; membershipId: string; role: string
}
export function requireRole(ctx: Workspace, ...roles: string[]) {
  if (!roles.includes(ctx.role)) throw new ForbiddenException()
}
export async function audit(tx: Tx, ctx: Pick<Workspace,'organisationId'|'userId'>, action: string, resourceId: string) {
  await tx.auditLog.create({ data: { organisationId: ctx.organisationId, actorUserId: ctx.userId, action, resourceId } })
}

@Injectable()
export class Tenants {
  constructor(private db: Database) {}

  private async discover(tx: Tx, userId: string) {
    await tx.$queryRaw`SELECT set_config('app.user_id',${userId},true),set_config('app.organisation_id','',true)`
    return tx.membership.findMany({ where: { userId, status: 'ACTIVE', organisation: { status: 'ACTIVE' } },
      include: { organisation: { select: { name: true, slug: true } } }, orderBy: { createdAt: 'asc' } })
  }
  list(userId: string) {
    return this.db.$transaction(async tx => {
      const result = []
      for (const m of await this.discover(tx,userId)) {
        await tx.$queryRaw`SELECT set_config('app.organisation_id',${m.organisationId},true)`
        const employee = await tx.employee.findFirst({where:{organisationId:m.organisationId,membershipId:m.id,status:'active'},select:{id:true}})
        const workplaces = m.role==='SUPERVISOR' ? await tx.supervisorWorkplace.findMany({where:{organisationId:m.organisationId,membershipId:m.id}}) : []
        result.push({organisationId:m.organisationId,organisationSlug:m.organisation.slug,organisationName:m.organisation.name,
          role:m.role.toLowerCase(),manageAttendanceCredentials:m.manageAttendanceCredentials,employeeId:employee?.id,workplaceIds:workplaces.map(w=>w.workplaceId)})
      }
      return result
    })
  }
  run<T>(userId: string, workspace: string, work: (tx: Tx, ctx: Workspace) => Promise<T>,
    options: { lockOrganisation?: boolean } = {}) {
    return this.db.$transaction(async tx => {
      const membership = (await this.discover(tx, userId)).find(m => m.organisationId === workspace || m.organisation.slug === workspace)
      if (!membership) throw new ForbiddenException()
      const organisationId = membership.organisationId
      await tx.$queryRaw`SELECT set_config('app.organisation_id',${organisationId},true)`
      const active = await tx.$queryRaw<{role: string}[]>`
        SELECT m.role FROM memberships m JOIN organisations o ON o.id=m.organisation_id JOIN users u ON u.id=m.user_id
        WHERE m.id=${membership.id}::uuid AND m.organisation_id=${organisationId}::uuid AND m.user_id=${userId}::uuid
        AND m.status='ACTIVE' AND o.status='ACTIVE' AND u.status='ACTIVE'
        FOR SHARE OF m,u
        ${options.lockOrganisation ? Prisma.sql`FOR NO KEY UPDATE OF o` : Prisma.sql`FOR SHARE OF o`}`
      if (!active.length) throw new ForbiddenException()
      return work(tx, { organisationId, membershipId: membership.id, userId, role: active[0].role })
    }, { maxWait: 10_000, timeout: 15_000 })
  }
  async provision(tx: Tx, userId: string, email: string, name: string) {
    const id = randomUUID()
    await tx.$queryRaw`SELECT set_config('app.user_id',${userId},true),set_config('app.organisation_id',${id},true)`
    const stem = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g,'') || 'workspace'
    const org = await tx.organisation.create({ data: { id, name, slug: `${stem}-${id.slice(0,8)}`, contactEmail: email } })
    await tx.membership.create({ data: { organisationId: id, userId, role: 'OWNER' } })
    const plan = await tx.subscriptionPlan.findFirstOrThrow({ where: { name: 'Micro', status: 'ACTIVE' }, orderBy: { version: 'desc' } })
    await tx.subscription.create({ data: { organisationId: id, planId: plan.id, priceSnapshotMinor: plan.priceMinor,
      trialEndsAt: new Date(Date.now() + 30 * 86400_000) } })
    await audit(tx, { organisationId: id, userId }, 'organisation.created', id)
    await audit(tx, { organisationId: id, userId }, `attendance.security.${org.attendanceSecurity}`, id)
    return org
  }
  create(userId: string, name: string) {
    return this.db.$transaction(async tx => {
      const user = await tx.user.findFirstOrThrow({ where: { id: userId, status: 'ACTIVE' } })
      return this.provision(tx, userId, user.email, name)
    })
  }
}
@Global()
@Module({ providers: [Tenants], exports: [Tenants] })
export class TenantModule {}
