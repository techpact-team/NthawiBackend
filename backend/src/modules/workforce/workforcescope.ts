import { ForbiddenException } from '@nestjs/common'
import { ApiError } from '../../common/api-error'
import { employeeLimitEnforced } from '../../config/environment'
import { Prisma } from '@prisma/client'
import { Tx, Workspace } from '../../database/tenant'

export async function allowance(tx: Tx, c: Workspace, kind: 'employee'|'workplace') {
  await tx.$queryRaw`SELECT id FROM subscriptions WHERE organisation_id=${c.organisationId}::uuid FOR UPDATE`
  const sub = await tx.subscription.findUniqueOrThrow({ where:{organisationId:c.organisationId}, include:{ plan:true } })
  const bound = kind === 'employee' ? sub.plan.employeeLimit : sub.plan.workplaceLimit
  // While the pilot suspends the employee limit, the row lock above still
  // serialises concurrent creations; the workplace limit is unaffected.
  if (bound === null || (kind === 'employee' && !employeeLimitEnforced())) return
  const where = { organisationId:c.organisationId }
  const count = kind === 'employee' ? await tx.employee.count({ where:{ ...where,status:{notIn:['deactivated','removed']} } })
    : await tx.workplace.count({ where:{ ...where,status:'active' } })
  if (count >= bound) throw new ApiError(kind === 'employee' ? 'EMPLOYEE_LIMIT_REACHED' : 'WORKPLACE_LIMIT_REACHED')
}
export async function localDate(tx: Tx, c: Workspace, timezone?: string) {
  if (timezone) {
    const [row] = await tx.$queryRaw<{day:Date}[]>`SELECT (clock_timestamp() AT TIME ZONE ${timezone})::date AS day`
    return row.day
  }
  const [row] = await tx.$queryRaw<{day:Date}[]>`SELECT (clock_timestamp() AT TIME ZONE timezone)::date AS day FROM organisations WHERE id=${c.organisationId}::uuid`
  return row.day
}
export function effective(day: Date) {
  return { effectiveFrom: { lte:day }, OR:[{effectiveTo:null},{effectiveTo:{gte:day}}] }
}
export async function workplaceScope(tx: Tx,c: Workspace,day?:Date): Promise<Prisma.WorkplaceWhereInput> {
  const where = { organisationId:c.organisationId }
  if (c.role === 'OWNER') return where
  if (c.role === 'SUPERVISOR') return { ...where, supervisors:{some:{membershipId:c.membershipId}} }
  if (c.role !== 'EMPLOYEE') throw new ForbiddenException()
  return { ...where, assignments:{some:{...effective(day ?? await localDate(tx,c)), employee:{membershipId:c.membershipId,status:'active'}}} }
}
