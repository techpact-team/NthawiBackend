import { HttpException } from '@nestjs/common'

const errors = {
  SESSION_EXPIRED: [401, 'Your session expired. Sign in again.'],
  RECENT_LOGIN_REQUIRED: [403, 'Sign in again before registering an attendance credential.'],
  ATTENDANCE_VERIFICATION_FAILED: [403, 'Personal attendance verification failed.'],
  CREDENTIAL_PENDING: [403, 'Your attendance credential is awaiting employer approval.'],
  CREDENTIAL_REVOKED: [403, 'Your attendance credential has been revoked.'],
  INVALID_REGISTRATION_CODE: [403, 'The registration code is invalid or no longer available. Ask your employer for a fresh code.'],
  INVALID_REGISTRATION_RESPONSE: [403, 'Registration verification failed. Obtain a new supervised code.'],
  REGISTRATION_CHALLENGE_INVALID: [403, 'The registration challenge has expired or is no longer available. Ask your employer for a fresh code.'],
  SUPERVISED_REGISTRATION_REQUIRED: [409, 'A new supervised registration is required.'],
  REPLACEMENT_REQUEST_REQUIRED: [409, 'Request replacement or explicitly confirm employer-initiated replacement.'],
  BACKUP_ELIGIBLE_CREDENTIAL: [409, 'This credential cannot satisfy the non-backup policy.'],
  CREDENTIAL_STATE_CONFLICT: [409, 'This credential cannot be reviewed in its current state.'],
  WORKPLACE_VERIFICATION_FAILED: [403, 'Workplace QR or PIN verification failed.'],
  STALE_LOCATION: [400, 'Capture a fresh location.'],
  INVITATION_EXPIRED: [400, 'This invitation has expired. Ask your employer to send a new one.'],
  INVITATION_INVALID: [400, 'This invitation link is not valid.'],
  INVITATION_REVOKED: [409, 'This invitation was replaced. Use the newest invitation or ask your employer to resend it.'],
  INVITATION_ALREADY_USED: [409, 'This invitation has already been used. Sign in instead.'],
  INACTIVE_EMPLOYEE: [403, 'Your employee profile is not active in this organisation.'],
  DEVICE_REGISTRATION_REQUIRED: [403, 'Register an attendance device and await employer approval before clocking in.'],
  CORRECTION_REQUEST_CONFLICT: [409, 'This request ID was already used for a different correction.'],
  CORRECTION_ALREADY_PENDING: [409, 'A pending correction request already exists for this shift.'],
  NO_SHIFT_FOR_CORRECTION: [404, 'No scheduled shift was found for this date.'],
  EMPLOYEE_HAS_ACTIVE_DEPENDENCIES: [409, 'Resolve open attendance sessions and pending correction requests before permanently removing this employee.'],
  PLATFORM_INVITATION_INVALID: [400, 'This administrator invitation link is not valid.'],
  PLATFORM_INVITATION_EXPIRED: [400, 'This administrator invitation has expired. Request a new invitation.'],
  PLATFORM_INVITATION_REVOKED: [409, 'This administrator invitation is no longer active.'],
  PLATFORM_INVITATION_ALREADY_USED: [409, 'This administrator invitation has already been used.'],
  PLATFORM_ADMIN_EXISTS: [409, 'This user is already an active platform administrator.'],
  LAST_ADMIN_PROTECTED: [409, 'The last operational platform administrator cannot be suspended or revoked.'],
  RATE_LIMITED: [429, 'Too many attempts. Try again later.'],
} as const
export const securityErrorCodes=Object.keys(errors)

export class ApiError extends HttpException {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1], errors[code][0])
  }
}
