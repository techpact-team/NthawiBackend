import { Tx } from '../../database/tenant'

/**
 * Reconcile unattended planned shifts on or after the current workplace local date
 * when assignments, workplaces, or schedule definitions change. Previously recorded
 * attendance, attempts, events, corrections, and past-date snapshots are preserved.
 */
export async function reconcileFutureShifts(
  tx: Tx,
  org: string,
  options: {
    employeeId?: string
    scheduleId?: string
    workplaceId?: string
    includeStartedToday?: boolean
  } = {},
) {
  const employeeId = options.employeeId ?? null
  const scheduleId = options.scheduleId ?? null
  const workplaceId = options.workplaceId ?? null
  const includeStartedToday = options.includeStartedToday ?? false

  return tx.$executeRaw`
    DELETE FROM planned_shifts ps
    WHERE ps.organisation_id = ${org}::uuid
      AND ps.status = 'PLANNED'
      AND ps.work_date >= (clock_timestamp() AT TIME ZONE ps.timezone)::date
      AND (${includeStartedToday}::boolean OR ps.scheduled_start_at > clock_timestamp())
      AND (${employeeId}::uuid IS NULL OR ps.employee_id = ${employeeId}::uuid)
      AND (${workplaceId}::uuid IS NULL OR ps.workplace_id = ${workplaceId}::uuid)
      AND (${scheduleId}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM schedule_assignments sa
        WHERE sa.organisation_id = ps.organisation_id
          AND sa.employee_id = ps.employee_id
          AND sa.schedule_id = ${scheduleId}::uuid
          AND ps.work_date BETWEEN sa.effective_from AND COALESCE(sa.effective_to, 'infinity'::date)
      ))
      -- When editing a schedule definition, keep existing future rows for days
      -- that are still working days; generateShifts updates them in place.
      AND (${scheduleId}::uuid IS NULL OR NOT EXISTS (
        SELECT 1 FROM schedule_days sd
        WHERE sd.organisation_id = ps.organisation_id
          AND sd.schedule_id = ${scheduleId}::uuid
          AND sd.day_of_week = extract(dow FROM ps.work_date)
          AND sd.is_working_day
      ))
      AND NOT EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.planned_shift_id = ps.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_attempts a WHERE a.planned_shift_id = ps.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_events ev WHERE ev.planned_shift_id = ps.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_corrections c WHERE c.planned_shift_id = ps.id)`
}

/**
 * Concurrency-safe, idempotent materialisation of near-term planned shifts.
 * Updates only unattended future/mismatched shifts without touching recorded
 * attendance or manual past/active shift fixtures.
 */
export async function generateShifts(tx: Tx, org: string, employee: string | null = null) {
  return tx.$executeRaw`
    INSERT INTO planned_shifts(organisation_id, employee_id, workplace_id, work_date,
      scheduled_start_at, scheduled_end_at, grace_period_minutes, planned_break_minutes, schedule_version, timezone)
    SELECT e.organisation_id, e.id, w.id, d.day, (d.day + sd.start_time) AT TIME ZONE w.timezone,
      ((d.day + sd.ends_next_day::int) + sd.end_time) AT TIME ZONE w.timezone,
      s.grace_period_minutes, sd.break_minutes, s.version, w.timezone
    FROM employees e
    JOIN employee_workplaces ew ON (ew.organisation_id, ew.employee_id) = (e.organisation_id, e.id)
    JOIN workplaces w ON (w.organisation_id, w.id) = (ew.organisation_id, ew.workplace_id)
    CROSS JOIN generate_series(-1, 1) n
    CROSS JOIN LATERAL (SELECT (clock_timestamp() AT TIME ZONE w.timezone)::date + n AS day) d
    JOIN schedule_assignments sa ON sa.organisation_id = e.organisation_id AND sa.employee_id = e.id
    JOIN work_schedules s ON (s.organisation_id, s.id) = (sa.organisation_id, sa.schedule_id)
    JOIN schedule_days sd ON sd.organisation_id = s.organisation_id AND sd.schedule_id = s.id AND sd.day_of_week = extract(dow FROM d.day)
    WHERE e.organisation_id = ${org}::uuid AND (${employee}::uuid IS NULL OR e.id = ${employee}::uuid)
      AND e.status = 'active' AND w.status = 'active' AND s.status = 'ACTIVE' AND ew.is_primary AND sd.is_working_day
      AND d.day BETWEEN e.employment_start_date AND coalesce(e.employment_end_date, 'infinity'::date)
      AND d.day BETWEEN ew.effective_from AND coalesce(ew.effective_to, 'infinity'::date)
      AND d.day BETWEEN sa.effective_from AND coalesce(sa.effective_to, 'infinity'::date)
      AND (d.day >= (clock_timestamp() AT TIME ZONE w.timezone)::date OR sd.ends_next_day)
    ON CONFLICT (organisation_id, employee_id, work_date) DO UPDATE
    SET workplace_id = EXCLUDED.workplace_id,
        scheduled_start_at = EXCLUDED.scheduled_start_at,
        scheduled_end_at = EXCLUDED.scheduled_end_at,
        grace_period_minutes = EXCLUDED.grace_period_minutes,
        planned_break_minutes = EXCLUDED.planned_break_minutes,
        schedule_version = EXCLUDED.schedule_version,
        timezone = EXCLUDED.timezone
    WHERE planned_shifts.status = 'PLANNED'
      AND NOT EXISTS (SELECT 1 FROM attendance_sessions s WHERE s.planned_shift_id = planned_shifts.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_attempts a WHERE a.planned_shift_id = planned_shifts.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_events ev WHERE ev.planned_shift_id = planned_shifts.id)
      AND NOT EXISTS (SELECT 1 FROM attendance_corrections c WHERE c.planned_shift_id = planned_shifts.id)
      AND planned_shifts.work_date >= (clock_timestamp() AT TIME ZONE planned_shifts.timezone)::date
      AND planned_shifts.scheduled_start_at > clock_timestamp()
      AND (
        planned_shifts.workplace_id IS DISTINCT FROM EXCLUDED.workplace_id
        OR planned_shifts.schedule_version IS DISTINCT FROM EXCLUDED.schedule_version
        OR planned_shifts.timezone IS DISTINCT FROM EXCLUDED.timezone
      )`
}
