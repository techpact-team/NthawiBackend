import { Tx } from '../../database/tenant'

// Previously materialised shifts are contractual snapshots. Roster edits take
// effect on dates not materialised yet; no historical expectation is rewritten.
export async function generateShifts(tx:Tx,org:string,employee:string|null=null) {
  return tx.$executeRaw`
    INSERT INTO planned_shifts(organisation_id,employee_id,workplace_id,work_date,
      scheduled_start_at,scheduled_end_at,grace_period_minutes,planned_break_minutes,schedule_version,timezone)
    SELECT e.organisation_id,e.id,w.id,d.day,(d.day+sd.start_time) AT TIME ZONE w.timezone,
      ((d.day+sd.ends_next_day::int)+sd.end_time) AT TIME ZONE w.timezone,s.grace_period_minutes,sd.break_minutes,s.version,w.timezone
    FROM employees e JOIN employee_workplaces ew ON (ew.organisation_id,ew.employee_id)=(e.organisation_id,e.id)
    JOIN workplaces w ON (w.organisation_id,w.id)=(ew.organisation_id,ew.workplace_id)
    CROSS JOIN generate_series(-1,1) n
    CROSS JOIN LATERAL (SELECT (now() AT TIME ZONE w.timezone)::date+n AS day) d
    JOIN schedule_assignments sa ON sa.organisation_id=e.organisation_id AND sa.employee_id=e.id
    JOIN work_schedules s ON (s.organisation_id,s.id)=(sa.organisation_id,sa.schedule_id)
    JOIN schedule_days sd ON sd.organisation_id=s.organisation_id AND sd.schedule_id=s.id AND sd.day_of_week=extract(dow FROM d.day)
    WHERE e.organisation_id=${org}::uuid AND (${employee}::uuid IS NULL OR e.id=${employee}::uuid)
      AND e.status='active' AND w.status='active' AND s.status='ACTIVE' AND ew.is_primary AND sd.is_working_day
      AND d.day BETWEEN e.employment_start_date AND coalesce(e.employment_end_date,'infinity'::date)
      AND d.day BETWEEN ew.effective_from AND coalesce(ew.effective_to,'infinity'::date)
      AND d.day BETWEEN sa.effective_from AND coalesce(sa.effective_to,'infinity'::date)
      AND (d.day >= (now() AT TIME ZONE w.timezone)::date OR sd.ends_next_day)
    ON CONFLICT(organisation_id,employee_id,work_date) DO NOTHING`
}
