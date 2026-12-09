import type { Tx } from '../../database/tenant'

export const registrationStates=['not_registered','pending_registration','pending_approval','registered_and_approved','revoked','replacement_required'] as const
export type RegistrationState=typeof registrationStates[number]

export const deviceRegistrationStatuses = ['registered', 'pending', 'required', 'revoked'] as const
export type DeviceRegistrationStatus = typeof deviceRegistrationStatuses[number]

// One scoped query for the visible roster. Readiness and registration progress
// are independent: an old approved key still works during supervised replacement.
export async function employeeReadiness(tx:Tx,organisationId:string,employeeIds:string[]) {
  const rows=await tx.$queryRaw<{
    id:string;attendanceRegistrationState:RegistrationState;attendanceReady:boolean;approvedAttendanceDeviceId:string|null
  }[]>`
    SELECT e.id,keys.approved_reference AS "approvedAttendanceDeviceId",
      CASE
        WHEN keys.reviewable THEN 'pending_approval'
        WHEN EXISTS (SELECT FROM device_registrations g WHERE g.organisation_id=e.organisation_id AND g.employee_id=e.id
          AND g.cancelled_at IS NULL AND g.consumed_at IS NULL AND g.expires_at>statement_timestamp())
           OR EXISTS (SELECT FROM attendance_challenges ch JOIN sessions session ON session.id=ch.session_id
             WHERE ch.organisation_id=e.organisation_id AND ch.employee_id=e.id
             AND ch.action='REGISTER' AND ch.binding IS NOT NULL AND ch.expires_at>statement_timestamp()
             AND session.user_id=account.id AND session.audience='ordinary' AND session.revoked_at IS NULL
             AND session.expires_at>statement_timestamp() AND session.created_at>=statement_timestamp()-interval '5 minutes')
          THEN 'pending_registration'
        WHEN e.replacement_requested_at IS NOT NULL THEN 'replacement_required'
        WHEN keys.usable THEN 'registered_and_approved'
        WHEN keys.needs_replacement THEN 'replacement_required'
        WHEN keys.revoked THEN 'revoked'
        ELSE 'not_registered'
      END AS "attendanceRegistrationState",
      (e.status='active' AND account.id IS NOT NULL AND
        (o.attendance_security='optional' OR coalesce(keys.usable,false))) AS "attendanceReady"
    FROM employees e JOIN organisations o ON o.id=e.organisation_id
    LEFT JOIN memberships m ON m.id=e.membership_id AND m.organisation_id=e.organisation_id AND m.status='ACTIVE'
    LEFT JOIN users account ON account.id=m.user_id AND account.status='ACTIVE'
    CROSS JOIN LATERAL (
      SELECT max(k.attendance_device_id) FILTER (WHERE k.status='approved') AS approved_reference,
        bool_or(k.status='approved' AND (o.attendance_security<>'required_non_backup' OR NOT k.backup_eligible)) AS usable,
        bool_or(k.status='pending' AND k.registration_id IS NOT NULL AND
          (o.attendance_security<>'required_non_backup' OR NOT k.backup_eligible)) AS reviewable,
        bool_or(k.status IN ('approved','pending')) AS needs_replacement,
        bool_or(k.status='revoked') AS revoked
      FROM personal_credentials k WHERE k.organisation_id=e.organisation_id AND k.employee_id=e.id
    ) keys
    WHERE e.organisation_id=${organisationId}::uuid AND e.id=ANY(${employeeIds}::uuid[])`
  return new Map(rows.map(({id,...readiness})=>[id,readiness]))
}

export function deviceRegistrationSummary(
  readiness: {
    attendanceRegistrationState: RegistrationState
    attendanceReady: boolean
    approvedAttendanceDeviceId: string | null
  },
  policy: string,
  credentials: { status: string; revocationReason: string | null }[],
) {
  const latest = credentials[0]
  let status: DeviceRegistrationStatus
  if (readiness.attendanceRegistrationState === 'registered_and_approved') {
    status = 'registered'
  } else if (
    readiness.attendanceRegistrationState === 'pending_registration' ||
    readiness.attendanceRegistrationState === 'pending_approval'
  ) {
    status = 'pending'
  } else if (
    readiness.attendanceRegistrationState === 'revoked' ||
    (readiness.attendanceRegistrationState === 'replacement_required' && !readiness.approvedAttendanceDeviceId && latest?.status === 'revoked')
  ) {
    status = 'revoked'
  } else {
    status = 'required'
  }
  return {
    status,
    detail: readiness.attendanceRegistrationState,
    policy,
    deviceRequired: policy !== 'optional',
    canClockInWithDevice: readiness.attendanceReady,
    approvedDeviceReference: readiness.approvedAttendanceDeviceId,
    revocationReason: status === 'revoked' ? (latest?.revocationReason ?? null) : null,
  }
}

export function sanitizeEmployeeCredential<T extends { approvedBy: string | null }>(credential: T): T {
  return { ...credential, approvedBy: null }
}
