import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, Injectable, Module, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common'
import { createHash } from 'node:crypto'
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator'
import { ApiError } from '../../common/api-error'
import { audit, requireRole, Tenants, Tx, Workspace } from '../../database/tenant'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { self } from '../attendance/attendance.service'
import { arrival, departure } from '../attendance/policy'
import { workplaceScope } from '../workforce/workforcescope'
import { generateShifts } from '../schedules/shifts'
import { ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiUuidPath, ApiWriteRequestHeader } from '../../common/api-contract.decorators'
import { CorrectionResponse } from '../../common/api-contract.dto'

class Submit {
  @ApiProperty({ format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' })
  @Matches(/^\d{4}-\d\d-\d\d$/) date!: string
  @ApiProperty({ enum: ['missed_check_in', 'missed_check_out', 'connection_failed', 'location_unverified', 'incorrect_record', 'credential_exception'] })
  @IsIn(['missed_check_in', 'missed_check_out', 'connection_failed', 'location_unverified', 'incorrect_record', 'credential_exception']) type!: string
  @ApiProperty({ minLength: 5, maxLength: 2000 })
  @IsString() @Length(5, 2000) reason!: string
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional() @IsString() @MaxLength(2000) supportingInfo?: string
  @ApiPropertyOptional({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '08:15' })
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) proposedCheckIn?: string
  @ApiPropertyOptional({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '17:05' })
  @IsOptional() @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) proposedCheckOut?: string
  @ApiPropertyOptional({ format: 'uuid', description: 'Optional idempotency key for safely retrying the same correction request.' })
  @IsOptional() @IsUUID() clientRequestId?: string
}

class Review {
  @ApiProperty({ enum: ['approved', 'rejected'] })
  @IsIn(['approved', 'rejected']) decision!: 'approved' | 'rejected'
  @ApiPropertyOptional({ maxLength: 2000 })
  @IsOptional() @IsString() @MaxLength(2000) note?: string
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function correctionFingerprint(input: Submit, fullReason: string) {
  return createHash('sha256')
    .update(JSON.stringify([input.date, input.type, fullReason, input.proposedCheckIn ?? null, input.proposedCheckOut ?? null]))
    .digest('hex')
}

@Injectable()
export class Corrections {
  async list(tx: Tx, c: Workspace, personal = false, id?: string) {
    const employeeId = personal || c.role === 'EMPLOYEE' ? (await self(tx, c)).id : undefined
    const sites = c.role === 'SUPERVISOR' && !personal
      ? await tx.workplace.findMany({ where: await workplaceScope(tx, c), select: { id: true } })
      : null
    const rows = await tx.attendanceCorrection.findMany({
      where: {
        organisationId: c.organisationId,
        id,
        employeeId,
        workplaceId: sites ? { in: sites.map(s => s.id) } : undefined,
      },
      orderBy: { createdAt: 'desc' },
      // The request fingerprint is internal idempotency metadata, not part of the contract.
      omit: { requestFingerprint: true },
    })
    const shifts = rows.length
      ? await tx.plannedShift.findMany({
          where: { organisationId: c.organisationId, id: { in: rows.map(r => r.plannedShiftId) } },
          select: { id: true, workDate: true, timezone: true },
        })
      : []
    const actors = await tx.user.findMany({
      where: { id: { in: [...new Set(rows.flatMap(r => r.reviewedBy ? [r.requestedBy, r.reviewedBy] : [r.requestedBy]))] },
        memberships: { some: { organisationId: c.organisationId } } },
      select: { id: true, fullName: true },
    })
    const names = new Map(actors.map(user => [user.id, user.fullName]))
    const byId = new Map(shifts.map(s => [s.id, s]))
    return rows.map(r => {
      const shift = byId.get(r.plannedShiftId)!
      const clock = (v: Date | null) => v?.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: shift.timezone })
      return {
        ...r,
        date: shift.workDate.toISOString().slice(0, 10),
        submittedAt: r.createdAt,
        proposedCheckIn: clock(r.proposedCheckInAt),
        proposedCheckOut: clock(r.proposedCheckOutAt),
        history: [
          { action: 'submitted', at: r.createdAt, actorName: names.get(r.requestedBy) ?? 'Employee' },
          ...(r.reviewedAt ? [{ action: r.status, at: r.reviewedAt, actorName: names.get(r.reviewedBy ?? '') ?? 'Reviewer', note: r.reviewComment }] : []),
        ],
      }
    })
  }

  async submit(tx: Tx, c: Workspace, input: Submit, headerIdempotencyKey?: string) {
    const workDate = new Date(input.date)
    if (!Number.isFinite(+workDate) || workDate.toISOString().slice(0, 10) !== input.date) {
      throw new BadRequestException()
    }

    let clientRequestId = input.clientRequestId
    if (!clientRequestId && headerIdempotencyKey !== undefined) {
      const normalized = headerIdempotencyKey.trim()
      if (!UUID_REGEX.test(normalized)) throw new BadRequestException()
      clientRequestId = normalized
    }

    const trimmedReason = input.reason.trim()
    const trimmedSupport = input.supportingInfo?.trim()
    if (trimmedReason.length < 5) throw new BadRequestException()
    const fullReason = trimmedSupport && trimmedSupport !== trimmedReason
      ? `${trimmedReason}\n${trimmedSupport}`
      : trimmedReason
    const fingerprint = correctionFingerprint(input, fullReason)

    const e = await self(tx, c)
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${e.id}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`

    if (clientRequestId) {
      const existingByKey = await tx.attendanceCorrection.findFirst({
        where: { organisationId: c.organisationId, employeeId: e.id, clientRequestId },
        select: { id: true, requestFingerprint: true },
      })
      if (existingByKey) {
        if (existingByKey.requestFingerprint && existingByKey.requestFingerprint !== fingerprint) {
          throw new ApiError('CORRECTION_REQUEST_CONFLICT')
        }
        return (await this.list(tx, c, true, existingByKey.id))[0]
      }
    }

    await generateShifts(tx, c.organisationId, e.id)
    const shift = await tx.plannedShift.findFirst({
      where: { organisationId: c.organisationId, employeeId: e.id, workDate, status: 'PLANNED' },
      include: { session: true },
    })
    if (!shift) throw new ApiError('NO_SHIFT_FOR_CORRECTION')

    const clock = async (time: string | undefined) => {
      if (!time) return null
      // Pick the occurrence closest to the actual shift for overnight work.
      const [row] = await tx.$queryRaw<{ instant: Date }[]>`SELECT instant FROM (
        SELECT ((${input.date}::date + n + ${time}::time) AT TIME ZONE ${shift.timezone}) AS instant FROM generate_series(-1,1) n
      ) v ORDER BY greatest(0,extract(epoch FROM ${shift.scheduledStartAt}::timestamptz-instant),extract(epoch FROM instant-${shift.scheduledEndAt}::timestamptz)) LIMIT 1`
      if (row.instant > new Date() || +row.instant < +shift.scheduledStartAt - 6 * 3600_000 || +row.instant > +shift.scheduledEndAt + 6 * 3600_000) {
        throw new BadRequestException()
      }
      return row.instant
    }

    const proposedCheckInAt = await clock(input.proposedCheckIn)
    const proposedCheckOutAt = await clock(input.proposedCheckOut)
    if (!proposedCheckInAt && !proposedCheckOutAt) throw new BadRequestException()
    const start = proposedCheckInAt ?? shift.session?.checkInAt
    const end = proposedCheckOutAt ?? shift.session?.checkOutAt
    if (!start || (end && end < start)) throw new BadRequestException()

    const pending = await tx.attendanceCorrection.findFirst({
      where: { organisationId: c.organisationId, plannedShiftId: shift.id, status: 'pending' },
      select: { id: true, clientRequestId: true, requestFingerprint: true },
    })
    if (pending) {
      if (!clientRequestId && pending.clientRequestId === null && pending.requestFingerprint === fingerprint) {
        return (await this.list(tx, c, true, pending.id))[0]
      }
      throw new ApiError('CORRECTION_ALREADY_PENDING')
    }

    const r = await tx.attendanceCorrection.create({
      data: {
        organisationId: c.organisationId,
        employeeId: e.id,
        workplaceId: shift.workplaceId,
        plannedShiftId: shift.id,
        attendanceSessionId: shift.session?.id,
        priorVersion: shift.session?.recordVersion ?? 0,
        originalCheckInAt: shift.session?.checkInAt,
        originalCheckOutAt: shift.session?.checkOutAt,
        requestedBy: c.userId,
        type: input.type,
        reason: fullReason,
        proposedCheckInAt,
        proposedCheckOutAt,
        clientRequestId: clientRequestId ?? null,
        requestFingerprint: fingerprint,
      },
    })
    await audit(tx, c, 'correction.submitted', r.id)
    await tx.outboxEvent.createMany({
      skipDuplicates: true,
      data: [{ organisationId: c.organisationId, kind: 'correction.submitted', resourceId: r.id, workplaceId: r.workplaceId }],
    })
    return (await this.list(tx, c, true, r.id))[0]
  }

  async review(tx: Tx, c: Workspace, id: string, input: Review) {
    requireRole(c, 'OWNER', 'SUPERVISOR')
    await tx.$queryRaw`SELECT id FROM attendance_corrections WHERE id=${id}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
    const [r] = await this.list(tx, c, false, id)
    if (!r || r.requestedBy === c.userId) throw new ForbiddenException()
    if (r.status === input.decision) return r
    if (r.status !== 'pending') throw new ConflictException()
    if (r.type === 'credential_exception' && !input.note?.trim()) throw new BadRequestException()
    await tx.$queryRaw`SELECT id FROM employees WHERE id=${r.employeeId}::uuid AND organisation_id=${c.organisationId}::uuid FOR UPDATE`
    const scope = { organisationId: c.organisationId, employeeId: r.employeeId, workplaceId: r.workplaceId, plannedShiftId: r.plannedShiftId }
    const shift = await tx.plannedShift.findFirstOrThrow({ where: { id: r.plannedShiftId, organisationId: c.organisationId }, include: { session: true } })
    if (input.decision === 'approved') {
      const s = shift.session
      if ((s?.recordVersion ?? 0) !== r.priorVersion) throw new ConflictException()
      const start = r.proposedCheckInAt ?? s?.checkInAt
      const end = r.proposedCheckOutAt ?? s?.checkOutAt ?? null
      if (!start || (end && end < start)) throw new BadRequestException()
      const data = {
        checkInAt: start,
        checkOutAt: end,
        sessionStatus: end ? 'COMPLETED' : +shift.scheduledEndAt + 5400_000 < Date.now() ? 'INCOMPLETE' : 'OPEN',
        checkInMethod: r.proposedCheckInAt ? 'CORRECTION' : s!.checkInMethod,
        checkOutMethod: r.proposedCheckOutAt ? 'CORRECTION' : s?.checkOutMethod,
        ...arrival(start, shift.scheduledStartAt, shift.graceMinutes),
        ...(end && departure(end, start, shift.scheduledEndAt)),
      }
      if (s) await tx.attendanceSession.update({ where: { id: s.id, recordVersion: r.priorVersion }, data: { ...data, recordVersion: { increment: 1 } } })
      else await tx.attendanceSession.create({ data: { ...scope, ...data, workDate: shift.workDate } })
      await tx.attendanceEvent.create({
        data: {
          ...scope,
          correctionId: id,
          eventType: 'ADJUSTMENT',
          occurredAt: new Date(),
          verificationMethod: 'CORRECTION',
          actorUserId: c.userId,
          adjustmentData: {
            before: { in: r.originalCheckInAt?.toISOString() ?? null, out: r.originalCheckOutAt?.toISOString() ?? null },
            after: { in: start.toISOString(), out: end?.toISOString() ?? null },
          },
        },
      })
    }
    await tx.attendanceCorrection.update({ where: { id }, data: { status: input.decision, reviewedAt: new Date(), reviewedBy: c.userId, reviewComment: input.note } })
    const kind = `correction.${input.decision}`
    await audit(tx, c, kind, id)
    const e = await tx.employee.findUniqueOrThrow({ where: { id: r.employeeId } })
    await tx.outboxEvent.createMany({
      skipDuplicates: true,
      data: [{ organisationId: c.organisationId, kind, resourceId: id, recipientId: e.membershipId, workplaceId: r.workplaceId }],
    })
    return (await this.list(tx, c, false, id))[0]
  }
}

@Controller('organisations/:org/corrections')
@UseGuards(SessionGuard)
@ApiCookieSession()
class CorrectionsController {
  constructor(private tenants: Tenants, private corrections: Corrections) {}

  @Get()
  @ApiOrganisationPath()
  @ApiOperation({ summary: 'List correction requests visible to the current organisation role.' })
  @ApiContractResponse(200, [CorrectionResponse], 'Correction records with proposals and append-only history.')
  list(@Actor() a: Identity, @Param('org') org: string) {
    return this.tenants.run(a.userId, org, (tx, c) => this.corrections.list(tx, c))
  }

  @Get('me')
  @ApiOrganisationPath()
  @ApiOperation({ summary: 'List correction requests submitted by the signed-in employee.' })
  @ApiContractResponse(200, [CorrectionResponse], 'The employee’s own correction requests.')
  mine(@Actor() a: Identity, @Param('org') org: string) {
    return this.tenants.run(a.userId, org, (tx, c) => this.corrections.list(tx, c, true))
  }

  @Post()
  @ApiOrganisationPath()
  @ApiWriteRequestHeader()
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'Optional UUID idempotency key (or pass clientRequestId in the body).' })
  @ApiOperation({ summary: 'Submit a correction request for a scheduled work date.' })
  @ApiContractResponse(201, CorrectionResponse, 'Pending correction request; the original attendance values are retained as snapshots.')
  create(
    @Actor() a: Identity,
    @Param('org') org: string,
    @Body() body: Submit,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.tenants.run(a.userId, org, (tx, c) => this.corrections.submit(tx, c, body, idempotencyKey))
  }

  @Post(':id/review')
  @ApiOrganisationPath()
  @ApiUuidPath()
  @ApiWriteRequestHeader()
  @ApiOperation({ summary: 'Approve or reject a correction (owner or scoped supervisor; not the requester).' })
  @ApiContractResponse(201, CorrectionResponse, 'Updated request and review history. An approval applies the correction transactionally.')
  review(@Actor() a: Identity, @Param('org') org: string, @Param('id', ParseUUIDPipe) id: string, @Body() body: Review) {
    return this.tenants.run(a.userId, org, (tx, c) => this.corrections.review(tx, c, id, body))
  }
}

@Module({ controllers: [CorrectionsController], providers: [Corrections] })
export class CorrectionsModule {}
