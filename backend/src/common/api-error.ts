import { HttpException } from '@nestjs/common'

const errors = {
  SESSION_EXPIRED: [401, 'Your session expired. Sign in again.'],
  RECENT_LOGIN_REQUIRED: [403, 'Sign in again before registering an attendance credential.'],
  ATTENDANCE_VERIFICATION_FAILED: [403, 'Personal attendance verification failed.'],
  CREDENTIAL_PENDING: [403, 'Your attendance credential is awaiting employer approval.'],
  CREDENTIAL_REVOKED: [403, 'Your attendance credential has been revoked.'],
} as const

export class ApiError extends HttpException {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1], errors[code][0])
  }
}
