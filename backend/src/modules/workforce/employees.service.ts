import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common'
import { Employee, Prisma } from '@prisma/client'
import { ApiError, ApiErrorCode } from '../../common/api-error'
import { createHmac } from 'node:crypto'
import { secretKey } from '../../common/secrets'
import { audit, requireRole, Tx, Workspace } from '../../database/tenant'
import { EmployeeInput } from './workforce.dto'
import { allowance, effective, localDate, workplaceScope } from './workforcescope'
import { Invitations } from './invitations.service'
import { employeeReadiness } from '../attendance/employee-readiness'
import { cancelRegistration } from '../attendance/device-registration'
import { closeMissing } from '../attendance/attendance.service'
import { generateShifts, reconcileFutureShifts } from '../schedules/shifts'

/**
 * Classifies a unique-index violation instead of returning a bare CONFLICT.
 * Prisma does not report the violated partial index (meta.target is null), so
 * the caller supplies the only classification its write can produce:
 * - an edit can change no unique column except email;
 * - creation holds the organisation lock (conflicting with every other tenant
 *   transaction's FOR SHARE lock), so its explicit duplicate checks are
 *   authoritative and a violation is an unexpected race: retrying the same
 *   request is safe and then receives the precise classification.
 */
export function employeeUniqueViolation(error: unknown, fallback: ApiErrorCode): unknown {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') return error
  const target = JSON.stringify(error.meta?.target ?? '')
  if (/create_request|createRequestId/.test(target)) return new ApiError('EMPLOYEE_REQUEST_CONFLICT')
  if (/employee_number|employeeCode/.test(target)) return new ApiError('EMPLOYEE_ID_CONFLICT')
  if (/email/.test(target)) return new ApiError('EMPLOYEE_EMAIL_EXISTS')
  return new ApiError(fallback)
}

@Injectable()
export class Employees {
  constructor(private invitations: Invitations) {}

  private async nextEmployeeCode(tx: Tx, organisationId: string): Promise<string> {
    for (;;) {
      const [row] = await tx.$queryRaw<{ seq: number }[]>`
        UPDATE organisations
        SET next_employee_number = next_employee_number + 1
        WHERE id = ${organisationId}::uuid
        RETURNING next_employee_number - 1 AS seq`
      const candidate = `EMP-${String(row.seq).padStart(4, '0')}`
      const existing = await tx.employee.findFirst({
        where: { organisationId, employeeCode: candidate },
        select: { id: true },
      })
      if (!existing) return candidate
    }
  }

  async list(tx: Tx, c: Workspace, id?: string, day?: Date) {
    const effectiveDay = day ?? await localDate(tx, c)
    const scope: Prisma.EmployeeWhereInput = {}
    if (c.role === 'EMPLOYEE') {
      scope.membershipId = c.membershipId
      scope.status = 'active'
    } else {
      scope.status = { not: 'removed' }
    }
    if (c.role === 'SUPERVISOR') {
      scope.assignments = { some: { ...effective(effectiveDay), workplace: await workplaceScope(tx, c, effectiveDay) } }
    }
    const rows = await tx.employee.findMany({
      where: { organisationId: c.organisationId, id, ...scope },
      orderBy: { fullName: 'asc' },
      // Internal idempotency and lifecycle metadata are not part of the employee API.
      omit: { createRequestId: true, createRequestFingerprint: true, removedAt: true },
      include: {
        assignments: { where: { ...effective(effectiveDay), isPrimary: true } },
        schedules: { where: effective(effectiveDay) },
        membership: { select: { supervised: { select: { workplaceId: true } } } },
      },
    })
    const readiness = rows.length ? await employeeReadiness(tx, c.organisationId, rows.map(e => e.id)) : new Map()
    return rows.map(({ assignments, schedules, membership, ...employee }) => ({
      ...employee,
      email: employee.email ?? '',
      ...readiness.get(employee.id)!,
      employmentStartDate: employee.employmentStartDate.toISOString().slice(0, 10),
      employmentEndDate: employee.employmentEndDate?.toISOString().slice(0, 10) ?? null,
      workplaceId: assignments[0]?.workplaceId ?? null,
      scheduleId: schedules[0]?.scheduleId ?? null,
      supervisedWorkplaceIds: membership?.supervised.map(w => w.workplaceId) ?? [],
    }))
  }

  private async assignWorkplace(tx: Tx, c: Workspace, e: Employee, workplaceId: string | null, day: Date) {
    const overlapping = await tx.employeeWorkplace.findMany({
      where: {
        organisationId: c.organisationId,
        employeeId: e.id,
        isPrimary: true,
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }],
      },
      orderBy: { effectiveFrom: 'asc' },
    })
    const current = overlapping.find(a => a.effectiveFrom <= day)
    const hasFutureRows = overlapping.some(a => a.effectiveFrom > day)
    if (!hasFutureRows && (current?.workplaceId ?? null) === workplaceId) return false
    if (workplaceId) {
      if (!await tx.workplace.findFirst({ where: { id: workplaceId, organisationId: c.organisationId, status: 'active' }, select: { id: true } }))
        throw new ApiError('WORKPLACE_UNAVAILABLE')
    }
    const toDelete = overlapping.filter(a => a.effectiveFrom >= day).map(a => a.id)
    if (toDelete.length) await tx.employeeWorkplace.deleteMany({ where: { id: { in: toDelete } } })
    const dayBefore = new Date(day.getTime() - 86400_000)
    for (const row of overlapping.filter(a => a.effectiveFrom < day)) {
      await tx.employeeWorkplace.update({ where: { id: row.id }, data: { effectiveTo: dayBefore } })
    }
    if (workplaceId) {
      await tx.employeeWorkplace.create({ data: { organisationId: c.organisationId, employeeId: e.id, workplaceId, effectiveFrom: day } })
    }
    return true
  }

  private async assignSchedule(tx: Tx, c: Workspace, e: Employee, scheduleId: string | null, day: Date) {
    const overlapping = await tx.scheduleAssignment.findMany({
      where: {
        organisationId: c.organisationId,
        employeeId: e.id,
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }],
      },
      orderBy: { effectiveFrom: 'asc' },
    })
    const current = overlapping.find(a => a.effectiveFrom <= day)
    const hasFutureRows = overlapping.some(a => a.effectiveFrom > day)
    if (!hasFutureRows && (current?.scheduleId ?? null) === scheduleId) return false
    if (scheduleId) {
      if (!await tx.workSchedule.findFirst({ where: { id: scheduleId, organisationId: c.organisationId, status: 'ACTIVE' }, select: { id: true } }))
        throw new ApiError('SCHEDULE_UNAVAILABLE')
    }
    const toDelete = overlapping.filter(a => a.effectiveFrom >= day).map(a => a.id)
    if (toDelete.length) await tx.scheduleAssignment.deleteMany({ where: { id: { in: toDelete } } })
    const dayBefore = new Date(day.getTime() - 86400_000)
    for (const row of overlapping.filter(a => a.effectiveFrom < day)) {
      await tx.scheduleAssignment.update({ where: { id: row.id }, data: { effectiveTo: dayBefore } })
    }
    if (scheduleId) {
      await tx.scheduleAssignment.create({ data: { organisationId: c.organisationId, employeeId: e.id, scheduleId, effectiveFrom: day } })
    }
    return true
  }

  async save(tx: Tx, c: Workspace, input: EmployeeInput, id?: string) {
    requireRole(c, 'OWNER')
    const { workplaceId, scheduleId, employeeCode: requestedCode, clientRequestId, ...rawData } = input
    const data = { ...rawData, email: rawData.email.trim().toLowerCase() }
    // The controller holds the organisation write lock for creation. Replays
    // must be resolved before checking current plan limits or assignments.
    const fingerprint = !id && clientRequestId ? createHmac('sha256', secretKey())
      .update(JSON.stringify(['employee-create-v1', c.organisationId, data.fullName, data.email,
        data.phone ?? null, data.position, data.role, requestedCode?.trim() || null,
        workplaceId ?? null, scheduleId ?? null])).digest('hex') : null
    if (!id && clientRequestId) {
      const prior = await tx.employee.findFirst({ where: { organisationId: c.organisationId, createRequestId: clientRequestId } })
      if (prior) {
        if (prior.status === 'removed' || prior.createRequestFingerprint !== fingerprint)
          throw new ApiError('EMPLOYEE_REQUEST_CONFLICT')
        return (await this.list(tx, c, prior.id))[0]
      }
    }
    const duplicate = await tx.employee.findFirst({ where: {
      organisationId: c.organisationId, email: data.email, status: { not: 'removed' },
      ...(id ? { id: { not: id } } : {}),
    }, select: { id: true } })
    if (duplicate) throw new ApiError('EMPLOYEE_EMAIL_EXISTS')
    const orgDay = await localDate(tx, c)
    let effectiveDay = orgDay
    if (workplaceId) {
      const site = await tx.workplace.findFirst({
        where: { id: workplaceId, organisationId: c.organisationId, status: 'active' },
        select: { timezone: true },
      })
      if (!site) throw new ApiError('WORKPLACE_UNAVAILABLE')
      const siteDay = await localDate(tx, c, site.timezone)
      if (siteDay < effectiveDay) effectiveDay = siteDay
    }

    let e: Employee
    let previous: Employee | undefined
    if (id) {
      await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid AND status<>'removed' FOR UPDATE`
      const old = await tx.employee.findFirstOrThrow({ where: { organisationId: c.organisationId, id, status: { not: 'removed' } } })
      previous = old
      if (old.membershipId && old.email !== data.email) throw new ApiError('EMPLOYEE_EMAIL_LOCKED')
      if (old.email !== data.email) await cancelRegistration(tx, c, id)
      const alignStart = effectiveDay < old.employmentStartDate && old.status === 'invited' && old.employmentStartDate.getTime() === orgDay.getTime()
      // Existing employee identifiers are immutable on edit.
      e = await tx.employee.update({
        where: { id },
        data: { ...data, ...(alignStart && { employmentStartDate: effectiveDay }) },
      }).catch(error => { throw employeeUniqueViolation(error, 'EMPLOYEE_EMAIL_EXISTS') })
      if (e.membershipId) {
        await tx.membership.updateMany({
          where: { id: e.membershipId, organisationId: c.organisationId, role: { not: 'OWNER' } },
          data: { role: e.role.toUpperCase(), ...(e.role !== 'supervisor' && { manageAttendanceCredentials: false }) },
        })
      }
    } else {
      await allowance(tx, c, 'employee')
      const employeeCode = requestedCode?.trim() || await this.nextEmployeeCode(tx, c.organisationId)
      // Identifiers of removed employees stay reserved; generated codes skip them.
      if (requestedCode?.trim() && await tx.employee.findFirst({ where: { organisationId: c.organisationId, employeeCode }, select: { id: true } }))
        throw new ApiError('EMPLOYEE_ID_CONFLICT')
      e = await tx.employee.create({
        data: { ...data, employeeCode, organisationId: c.organisationId, employmentStartDate: effectiveDay,
          createRequestId: clientRequestId ?? null, createRequestFingerprint: fingerprint },
      }).catch(error => { throw employeeUniqueViolation(error, 'CONCURRENT_UPDATE') })
    }

    const workplaceChanged = await this.assignWorkplace(tx, c, e, workplaceId ?? null, effectiveDay)
    const scheduleChanged = await this.assignSchedule(tx, c, e, scheduleId ?? null, effectiveDay)

    if (e.membershipId) {
      await tx.supervisorWorkplace.deleteMany({ where: { organisationId: c.organisationId, membershipId: e.membershipId } })
      if (e.role === 'supervisor' && workplaceId) {
        await tx.supervisorWorkplace.create({ data: { organisationId: c.organisationId, membershipId: e.membershipId, workplaceId } })
      }
    }

    if (e.status === 'active' && (!id || workplaceChanged || scheduleChanged)) {
      await reconcileFutureShifts(tx, c.organisationId, { employeeId: e.id, includeStartedToday: true })
      await generateShifts(tx, c.organisationId, e.id)
    }

    // Only an identity change replaces a live invitation. An unrelated profile
    // or schedule edit must not silently invalidate a link already emailed.
    if (e.status === 'invited' && (!previous || previous.email !== e.email || previous.role !== e.role)) {
      await this.invitations.issue(tx, e)
    }
    await audit(tx, c, id ? 'employee.updated' : 'employee.invited', e.id)
    return (await this.list(tx, c, e.id))[0]
  }

  async setActive(tx: Tx, c: Workspace, id: string, active: boolean) {
    requireRole(c, 'OWNER')
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid AND status<>'removed' FOR UPDATE`
    const e = await tx.employee.findFirstOrThrow({ where: { id, organisationId: c.organisationId, status: { not: 'removed' } } })
    if (e.membershipId === c.membershipId) throw new ForbiddenException()

    if ((e.status !== 'deactivated') !== active) {
      if (active) await allowance(tx, c, 'employee')
      const status = active ? (e.membershipId ? 'active' : 'invited') : 'deactivated'
      if (!active) {
        await cancelRegistration(tx, c, id)
        await tx.attendanceChallenge.deleteMany({ where: { organisationId: c.organisationId, employeeId: id } })
        const approved = await tx.personalCredential.findMany({
          where: { organisationId: c.organisationId, employeeId: id, status: 'approved' },
          select: { id: true },
        })
        if (approved.length) {
          await tx.personalCredential.updateMany({
            where: { organisationId: c.organisationId, employeeId: id, status: 'approved' },
            data: { status: 'revoked', revokedAt: new Date(), revocationReason: 'employer_decision' },
          })
          for (const key of approved) {
            await audit(tx, c, 'credential.revoked_on_deactivation', key.id)
          }
        }
        await reconcileFutureShifts(tx, c.organisationId, { employeeId: id, includeStartedToday: true })
      }
      await tx.employee.update({
        where: { id },
        data: { status, ...(!active && { replacementRequestedAt: null }) },
      })
      if (e.membershipId) {
        const changed = await tx.membership.updateMany({
          where: { id: e.membershipId, organisationId: c.organisationId, role: { not: 'OWNER' } },
          data: { status: active ? 'ACTIVE' : 'INACTIVE', ...(!active && { manageAttendanceCredentials: false }) },
        })
        if (!changed.count) throw new ForbiddenException()
      }
      const revokedInvites = await tx.$queryRaw<{ id: string }[]>`
        UPDATE invitations SET revoked_at=clock_timestamp()
        WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${id}::uuid AND revoked_at IS NULL AND accepted_at IS NULL
        RETURNING id`
      if (revokedInvites.length) {
        const inviteIds = revokedInvites.map(i => i.id)
        await tx.$executeRaw`
          UPDATE auth_mail
          SET status='permanent_failure', last_error='INVITATION_REVOKED', sent_at=COALESCE(sent_at, clock_timestamp())
          WHERE organisation_id=${c.organisationId}::uuid AND invitation_id=ANY(${inviteIds}::uuid[])
            AND status IN ('queued','temporary_failure')`
      }
      if (status === 'invited') await this.invitations.issue(tx, { ...e, status })
      if (status === 'active') await generateShifts(tx, c.organisationId, id)
      await audit(tx, c, active ? 'employee.reactivated' : 'employee.deactivated', id)
    }
    return (await this.list(tx, c, id))[0]
  }

  async remove(tx: Tx, c: Workspace, id: string) {
    requireRole(c, 'OWNER')
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid AND status<>'removed' FOR UPDATE`
    const e = await tx.employee.findFirst({ where: { id, organisationId: c.organisationId, status: { not: 'removed' } } })
    if (!e) throw new NotFoundException()
    if (e.membershipId === c.membershipId) throw new ForbiddenException()

    if (e.membershipId) {
      const member = await tx.membership.findFirst({
        where: { id: e.membershipId, organisationId: c.organisationId },
        select: { role: true },
      })
      if (member?.role === 'OWNER') throw new ForbiddenException()
    }

    await closeMissing(tx, c.organisationId, id)
    const [openSession, pendingCorrection] = await Promise.all([
      tx.attendanceSession.findFirst({ where: { organisationId: c.organisationId, employeeId: id, sessionStatus: 'OPEN' }, select: { id: true } }),
      tx.attendanceCorrection.findFirst({ where: { organisationId: c.organisationId, employeeId: id, status: 'pending' }, select: { id: true } }),
    ])
    if (openSession || pendingCorrection) throw new ApiError('EMPLOYEE_HAS_ACTIVE_DEPENDENCIES')

    const orgDay = await localDate(tx, c)
    const now = new Date()

    await cancelRegistration(tx, c, id)
    await tx.attendanceChallenge.deleteMany({ where: { organisationId: c.organisationId, employeeId: id } })
    const approved = await tx.personalCredential.findMany({
      where: { organisationId: c.organisationId, employeeId: id, status: 'approved' },
      select: { id: true },
    })
    if (approved.length) {
      await tx.personalCredential.updateMany({
        where: { organisationId: c.organisationId, employeeId: id, status: 'approved' },
        data: { status: 'revoked', revokedAt: now, revocationReason: 'employee_removed' },
      })
      for (const key of approved) {
        await audit(tx, c, 'credential.revoked_on_removal', key.id)
      }
    }

    await this.assignWorkplace(tx, c, e, null, orgDay)
    await this.assignSchedule(tx, c, e, null, orgDay)
    await reconcileFutureShifts(tx, c.organisationId, { employeeId: id, includeStartedToday: true })

    const invites = await tx.invitation.findMany({
      where: { organisationId: c.organisationId, employeeId: id },
      select: { id: true },
    })
    if (invites.length) {
      const inviteIds = invites.map(i => i.id)
      await tx.$executeRaw`
        DELETE FROM auth_mail
        WHERE organisation_id=${c.organisationId}::uuid AND invitation_id=ANY(${inviteIds}::uuid[])
          AND status IN ('queued','sending','temporary_failure')`
      await tx.$executeRaw`
        UPDATE invitations
        SET revoked_at=COALESCE(revoked_at, clock_timestamp()), email='[removed]'
        WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${id}::uuid`
    }

    await tx.$executeRaw`
      UPDATE attendance_attempts SET latitude=NULL, longitude=NULL
      WHERE organisation_id=${c.organisationId}::uuid AND employee_id=${id}::uuid AND (latitude IS NOT NULL OR longitude IS NOT NULL)`

    if (e.membershipId) {
      await tx.supervisorWorkplace.deleteMany({ where: { organisationId: c.organisationId, membershipId: e.membershipId } })
      await tx.membership.updateMany({
        where: { id: e.membershipId, organisationId: c.organisationId, role: { not: 'OWNER' } },
        data: { status: 'INACTIVE', manageAttendanceCredentials: false },
      })
    }

    const endDate = e.employmentEndDate ?? (orgDay >= e.employmentStartDate ? orgDay : e.employmentStartDate)
    await tx.employee.update({
      where: { id },
      data: {
        status: 'removed',
        removedAt: now,
        fullName: 'Removed employee',
        createRequestFingerprint: null,
        email: null,
        phone: null,
        membershipId: null,
        replacementRequestedAt: null,
        employmentEndDate: endDate,
      },
    })

    await audit(tx, c, 'employee.permanently_removed', id)
  }

  async invite(tx: Tx, c: Workspace, id: string, shared: boolean) {
    requireRole(c, 'OWNER')
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid AND status<>'removed' FOR UPDATE`
    const e = await tx.employee.findFirstOrThrow({ where: { id, organisationId: c.organisationId, status: { not: 'removed' } } })
    await audit(tx, c, 'employee.invited', id)
    return this.invitations.issue(tx, e, shared)
  }
}
