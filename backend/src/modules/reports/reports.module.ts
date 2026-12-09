import { Controller, Get, Header, Module, Param, Query, UseGuards } from '@nestjs/common'
import { Tenants, Tx, Workspace } from '../../database/tenant'
import { AttendanceModule, RangeQuery, Register, dates } from '../attendance/attendance.module'
import { self } from '../attendance/attendance.service'
import { effective, localDate, workplaceScope } from '../workforce/workforcescope'
import { Actor, SessionGuard } from '../auth/session.guard'
import type { Identity } from '../auth/auth.service'
import { ApiOperation } from '@nestjs/swagger'
import { ApiContractCsv, ApiContractResponse, ApiCookieSession, ApiOrganisationPath, ApiRangeQuery } from '../../common/api-contract.decorators'
import { DashboardAnalyticsResponse, DashboardSummaryResponse, DashboardTrendResponse } from '../../common/api-contract.dto'

type Rows = Awaited<ReturnType<Register['rows']>>

export function summary(rows: Rows) {
  const expected = rows.length
  const checkedIn = rows.filter(r => r.checkIn).length
  const count = (status: string) => rows.filter(r => r.attendanceStatus === status).length
  const onTime = count('on_time')
  const durations = rows.flatMap(r => r.grossDurationSeconds === null ? [] : [r.grossDurationSeconds])
  return {
    expected,
    checkedIn,
    onTime,
    late: count('late'),
    absent: count('absent'),
    overdue: count('not_checked_in'),
    notYet: count('not_due'),
    working: rows.filter(r => r.sessionStatus === 'OPEN').length,
    incomplete: rows.filter(r => r.sessionStatus === 'INCOMPLETE').length,
    checkedOut: rows.filter(r => r.sessionStatus === 'COMPLETED').length,
    grossDurationSeconds: durations.length ? durations.reduce((sum, seconds) => sum + seconds, 0) : null,
    attendancePercent: expected ? 100 * checkedIn / expected : null,
    punctualityPercent: checkedIn ? 100 * onTime / checkedIn : null,
  }
}

function roundHours(seconds: number | null) {
  return seconds === null ? null : Number((seconds / 3600).toFixed(2))
}

function weekStartIso(dateStr: string) {
  const date = new Date(`${dateStr}T00:00:00Z`)
  const dow = date.getUTCDay()
  const diffToMonday = dow === 0 ? -6 : 1 - dow
  date.setUTCDate(date.getUTCDate() + diffToMonday)
  return date.toISOString().slice(0, 10)
}

function summarizeTrendBucket(period: string, from: string, to: string, rows: Rows) {
  const base = summary(rows)
  const completedCount = base.checkedOut
  const totalSeconds = base.grossDurationSeconds
  const avgSeconds = completedCount && totalSeconds !== null ? Math.round(totalSeconds / completedCount) : null
  return {
    period,
    from,
    to,
    ...base,
    absentPercent: base.expected ? 100 * base.absent / base.expected : null,
    latePercent: base.checkedIn ? 100 * base.late / base.checkedIn : null,
    completedHours: roundHours(totalSeconds),
    averageCompletedHours: roundHours(avgSeconds),
  }
}

function aggregateHours(rows: Rows) {
  const completedDurations = rows.flatMap(r => r.sessionStatus === 'COMPLETED' && r.grossDurationSeconds !== null ? [r.grossDurationSeconds] : [])
  const completedSessions = completedDurations.length
  const incompleteSessions = rows.filter(r => r.sessionStatus === 'INCOMPLETE').length
  const openSessions = rows.filter(r => r.sessionStatus === 'OPEN').length
  const totalCompletedSeconds = completedSessions ? completedDurations.reduce((sum, s) => sum + s, 0) : null
  const averageCompletedSeconds = completedSessions && totalCompletedSeconds !== null ? Math.round(totalCompletedSeconds / completedSessions) : null
  return {
    completedSessions,
    incompleteSessions,
    openSessions,
    totalCompletedSeconds,
    totalCompletedHours: roundHours(totalCompletedSeconds),
    averageCompletedSeconds,
    averageCompletedHours: roundHours(averageCompletedSeconds),
  }
}

export function attendanceCsv(rows: Rows) {
  return [['Work date', 'Employee ID', 'Workplace ID', 'Arrival', 'Check in', 'Check out', 'Elapsed seconds'],
    ...rows.map(r => [r.reportDate, r.employeeId, r.workplaceId, r.attendanceStatus, r.checkIn?.at, r.checkOut?.at, r.grossDurationSeconds])]
    .map(row => row.map(csvCell).join(',')).join('\r\n')
}
export function csvCell(value: unknown) {
  const text = String(value ?? '')
  return `"${(/^[\s]*[=+\-@]|^[\t\r\n]/.test(text) ? "'" : '') + text.replace(/"/g, '""')}"`
}

@Controller('organisations/:org')
@UseGuards(SessionGuard)
@ApiCookieSession()
class ReportsController {
  constructor(private tenants: Tenants, private register: Register) {}

  @Get('dashboard/summary')
  @ApiOrganisationPath()
  @ApiRangeQuery()
  @ApiOperation({ summary: 'Summarize attendance for an inclusive local-date range.' })
  @ApiContractResponse(200, DashboardSummaryResponse, 'Counts, duration totals and nullable percentage metrics.')
  total(@Actor() a: Identity, @Param('org') org: string, @Query() q: RangeQuery) {
    return this.tenants.run(a.userId, org, async (tx, c) => summary(await this.register.rows(tx, c, q)))
  }

  @Get('dashboard/analytics')
  @ApiOrganisationPath()
  @ApiRangeQuery()
  @ApiOperation({
    summary: 'Read consolidated workforce, attendance, trend and working-hours analytics for the employer dashboard.',
    description: 'All metrics derive from persisted records in the organisation timezone and obey role scoping (owner, workplace-scoped supervisor, or self-scoped employee). Completed working hours exclude open and incomplete sessions.',
  })
  @ApiContractResponse(200, DashboardAnalyticsResponse, 'Role-scoped workforce counts, attendance rates, daily/weekly/monthly trends, and completed working hours breakdowns.')
  analytics(@Actor() a: Identity, @Param('org') org: string, @Query() q: RangeQuery) {
    return this.tenants.run(a.userId, org, (tx, c) => this.buildAnalytics(tx, c, q))
  }

  private async buildAnalytics(tx: Tx, c: Workspace, q: RangeQuery) {
    dates(q)
    const [orgRow, day] = await Promise.all([
      tx.organisation.findUniqueOrThrow({ where: { id: c.organisationId }, select: { timezone: true } }),
      localDate(tx, c),
    ])

    const rows = await this.register.rows(tx, c, q)
    const scopedEmployeeId = c.role === 'EMPLOYEE' ? (await self(tx, c)).id : q.employeeId
    const supervisorSites = c.role === 'SUPERVISOR'
      ? await tx.workplace.findMany({ where: { ...await workplaceScope(tx, c, day), id: q.workplaceId }, select: { id: true, name: true } })
      : null

    const workplaceFilterIds = supervisorSites ? supervisorSites.map(s => s.id) : (q.workplaceId ? [q.workplaceId] : null)

    const employees = await tx.employee.findMany({
      where: {
        organisationId: c.organisationId,
        id: scopedEmployeeId,
        status: c.role === 'EMPLOYEE' ? 'active' : { not: 'removed' },
        ...(workplaceFilterIds && {
          assignments: { some: { ...effective(day), isPrimary: true, workplaceId: { in: workplaceFilterIds } } },
        }),
      },
      select: {
        id: true,
        employeeCode: true,
        fullName: true,
        status: true,
        membershipId: true,
        assignments: {
          where: { ...effective(day), isPrimary: true },
          select: { workplaceId: true, workplace: { select: { id: true, name: true } } },
        },
      },
    })

    const workplaceTotals = new Map<string, {
      workplaceId: string | null
      workplaceName: string
      total: number
      active: number
      invited: number
      awaitingActivation: number
      deactivated: number
    }>()

    let activeCount = 0
    let invitedCount = 0
    let awaitingActivationCount = 0
    let deactivatedCount = 0

    for (const emp of employees) {
      const isActive = emp.status === 'active'
      const isInvited = emp.status === 'invited'
      const isAwaiting = isInvited && emp.membershipId === null
      const isDeactivated = emp.status === 'deactivated'
      if (isActive) activeCount++
      if (isInvited) invitedCount++
      if (isAwaiting) awaitingActivationCount++
      if (isDeactivated) deactivatedCount++

      const site = emp.assignments[0]?.workplace ?? null
      const key = site?.id ?? '__unassigned__'
      const bucket = workplaceTotals.get(key) ?? {
        workplaceId: site?.id ?? null,
        workplaceName: site?.name ?? 'Unassigned',
        total: 0,
        active: 0,
        invited: 0,
        awaitingActivation: 0,
        deactivated: 0,
      }
      bucket.total++
      if (isActive) bucket.active++
      if (isInvited) bucket.invited++
      if (isAwaiting) bucket.awaitingActivation++
      if (isDeactivated) bucket.deactivated++
      workplaceTotals.set(key, bucket)
    }

    const baseAttendance = summary(rows)
    const distinct = (list: Rows) => new Set(list.map(r => r.employeeId)).size
    const attendance = {
      ...baseAttendance,
      scheduledEmployees: distinct(rows),
      presentEmployees: distinct(rows.filter(r => r.checkIn)),
      absentEmployees: distinct(rows.filter(r => r.attendanceStatus === 'absent')),
      lateEmployees: distinct(rows.filter(r => r.attendanceStatus === 'late')),
      missingClockOuts: baseAttendance.incomplete,
      missingClockOutEmployees: distinct(rows.filter(r => r.sessionStatus === 'INCOMPLETE')),
    }

    const dailyMap = new Map<string, Rows>()
    const weeklyMap = new Map<string, Rows>()
    const monthlyMap = new Map<string, Rows>()
    const byEmployeeRows = new Map<string, Rows>()
    const byWorkplaceRows = new Map<string, Rows>()

    for (const row of rows) {
      const dayKey = row.reportDate!
      if (!dailyMap.has(dayKey)) dailyMap.set(dayKey, [])
      dailyMap.get(dayKey)!.push(row)

      const wkKey = weekStartIso(dayKey)
      if (!weeklyMap.has(wkKey)) weeklyMap.set(wkKey, [])
      weeklyMap.get(wkKey)!.push(row)

      const moKey = dayKey.slice(0, 7)
      if (!monthlyMap.has(moKey)) monthlyMap.set(moKey, [])
      monthlyMap.get(moKey)!.push(row)

      if (!byEmployeeRows.has(row.employeeId)) byEmployeeRows.set(row.employeeId, [])
      byEmployeeRows.get(row.employeeId)!.push(row)

      if (!byWorkplaceRows.has(row.workplaceId)) byWorkplaceRows.set(row.workplaceId, [])
      byWorkplaceRows.get(row.workplaceId)!.push(row)
    }

    const daily = [...dailyMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, bucket]) => summarizeTrendBucket(date, date, date, bucket))

    const weekly = [...weeklyMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([weekStart, bucket]) => {
        const end = new Date(`${weekStart}T00:00:00Z`)
        end.setUTCDate(end.getUTCDate() + 6)
        return summarizeTrendBucket(weekStart, weekStart, end.toISOString().slice(0, 10), bucket)
      })

    const monthly = [...monthlyMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([monthKey, bucket]) => {
        const [yr, mo] = monthKey.split('-').map(Number)
        const lastDay = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10)
        return summarizeTrendBucket(monthKey, `${monthKey}-01`, lastDay, bucket)
      })

    const rowEmployeeIds = [...byEmployeeRows.keys()]
    const rowWorkplaceIds = [...byWorkplaceRows.keys()]
    const [employeeMetaRows, workplaceMetaRows] = await Promise.all([
      rowEmployeeIds.length
        ? tx.employee.findMany({
            where: { organisationId: c.organisationId, id: { in: rowEmployeeIds } },
            select: { id: true, employeeCode: true, fullName: true },
          })
        : [],
      rowWorkplaceIds.length
        ? tx.workplace.findMany({
            where: { organisationId: c.organisationId, id: { in: rowWorkplaceIds } },
            select: { id: true, name: true },
          })
        : [],
    ])
    const empMeta = new Map(employeeMetaRows.map(e => [e.id, e]))
    const siteMeta = new Map(workplaceMetaRows.map(w => [w.id, w]))

    const byEmployee = [...byEmployeeRows.entries()]
      .map(([employeeId, empRows]) => {
        const meta = empMeta.get(employeeId)
        return {
          employeeId,
          employeeCode: meta?.employeeCode ?? '',
          fullName: meta?.fullName ?? 'Employee',
          ...aggregateHours(empRows),
        }
      })
      .sort((a, b) => a.fullName.localeCompare(b.fullName))

    const byWorkplace = [...byWorkplaceRows.entries()]
      .map(([workplaceId, siteRows]) => ({
        workplaceId,
        workplaceName: siteMeta.get(workplaceId)?.name ?? 'Workplace',
        ...aggregateHours(siteRows),
      }))
      .sort((a, b) => a.workplaceName.localeCompare(b.workplaceName))

    return {
      range: { from: q.from, to: q.to, timezone: orgRow.timezone },
      workforce: {
        total: employees.length,
        active: activeCount,
        invited: invitedCount,
        awaitingActivation: awaitingActivationCount,
        deactivated: deactivatedCount,
        byWorkplace: [...workplaceTotals.values()].sort((a, b) => a.workplaceName.localeCompare(b.workplaceName)),
      },
      attendance,
      trends: { daily, weekly, monthly },
      workingHours: {
        ...aggregateHours(rows),
        byEmployee,
        byWorkplace,
      },
    }
  }

  @Get(['reports/attendance', 'reports/punctuality', 'reports/working-hours'])
  @ApiOrganisationPath()
  @ApiRangeQuery()
  @ApiOperation({ summary: 'Read daily attendance metrics grouped by date and workplace.' })
  @ApiContractResponse(200, [DashboardTrendResponse], 'Daily role-scoped summaries. The three route names currently return the same summary fields.')
  trends(@Actor() a: Identity, @Param('org') org: string, @Query() q: RangeQuery) {
    return this.tenants.run(a.userId, org, async (tx, c) => {
      const groups = new Map<string, Rows>()
      for (const r of await this.register.rows(tx, c, q)) {
        const key = `${r.reportDate}:${r.workplaceId}`
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key)!.push(r)
      }
      return [...groups.values()].map(rows => ({ date: rows[0].reportDate, workplaceId: rows[0].workplaceId, ...summary(rows) }))
    })
  }

  @Get('reports/export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="attendance.csv"')
  @ApiOrganisationPath()
  @ApiRangeQuery()
  @ApiOperation({ summary: 'Download attendance rows as CSV.' })
  @ApiContractCsv('CSV attachment with work date, employee/workplace IDs, attendance state, event timestamps and elapsed seconds.')
  export(@Actor() a: Identity, @Param('org') org: string, @Query() q: RangeQuery) {
    return this.tenants.run(a.userId, org, async (tx, c) => {
      const rows = await this.register.rows(tx, c, q)
      return attendanceCsv(rows)
    })
  }
}

@Module({ imports: [AttendanceModule], controllers: [ReportsController] })
export class ReportsModule {}
