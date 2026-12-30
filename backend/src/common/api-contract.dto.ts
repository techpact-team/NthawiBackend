import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { securityErrorCodes } from './api-error'
import { deviceRegistrationStatuses, registrationStates } from '../modules/attendance/employee-readiness'

export class ApiErrorDetailResponse {
  @ApiProperty({ enum: ['INVALID_INPUT', 'UNAUTHENTICATED', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'TOO_LARGE', 'UNAVAILABLE', 'REQUEST_TIMEOUT','SERVER_ERROR',...securityErrorCodes] })
  code!: string
  @ApiProperty({ example: 'Check the supplied information.' }) message!: string
}

/** Public error envelope emitted by SafeErrors and the pre-routing write guard. */
export class ApiErrorResponse {
  @ApiProperty({format:'uuid'}) requestId!:string
  @ApiProperty({ enum: [false] }) success!: false
  @ApiProperty({ type: ApiErrorDetailResponse }) error!: ApiErrorDetailResponse
  @ApiProperty({ example: 'Check the supplied information.' }) message!: string
}

export class HealthResponse {
  @ApiProperty({ enum: ['ok'] }) status!: 'ok'
}

export class SafeUserResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty({ type: 'string', nullable: true }) phone!: string | null
}

export class MembershipResponse {
  @ApiProperty({description:'Explicit supervisor delegation, effective only within assigned workplaces. Owners have independent authority.'}) manageAttendanceCredentials!:boolean
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty() organisationSlug!: string
  @ApiProperty() organisationName!: string
  @ApiProperty({ enum: ['owner', 'supervisor', 'employee'] }) role!: string
  @ApiPropertyOptional({ format: 'uuid' }) employeeId?: string
  @ApiProperty({ type: [String], items: { type: 'string', format: 'uuid' } }) workplaceIds!: string[]
}

export class AuthDescriptionResponse {
  @ApiProperty({ type: SafeUserResponse }) user!: SafeUserResponse
  @ApiProperty() platformAdmin!: boolean
  @ApiProperty({ type: [MembershipResponse] }) memberships!: MembershipResponse[]
}

export class OrganisationResponse {
  @ApiPropertyOptional({enum:['automatic','supervised']}) registrationMode?:string
  @ApiProperty({enum:['optional','required','required_non_backup']}) attendanceSecurity!:string
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() name!: string
  @ApiProperty() slug!: string
  @ApiProperty({ type: 'string', nullable: true }) businessType!: string | null
  @ApiProperty() contactEmail!: string
  @ApiProperty({ type: 'string', nullable: true }) contactPhone!: string | null
  @ApiProperty() timezone!: string
  @ApiProperty() currency!: string
  @ApiProperty({ type: 'string', nullable: true }) logoKey!: string | null
  @ApiProperty() status!: string
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) onboardingCompletedAt!: Date | null
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ format: 'date-time' }) updatedAt!: Date
}

export class WorkspaceSettingsResponse {
  @ApiProperty({ enum: [5] }) pinLength!: 5
  @ApiProperty() allowPinEntry!: boolean
  @ApiProperty({type:'number',nullable:true,description:'No organisation-wide accuracy limit. Use the assigned workplace maxAccuracyMetres.'}) minGpsAccuracyMeters!:number|null
  @ApiProperty({type:'boolean',nullable:true,description:'No organisation preference is stored for this setting.'}) notifyLateArrivals!: boolean|null
  @ApiProperty({type:'boolean',nullable:true,description:'No organisation preference is stored for this setting.'}) notifyMissedCheckouts!: boolean|null
  @ApiProperty({type:'boolean',nullable:true,description:'No organisation preference is stored for this setting.'}) notifyCorrectionRequests!: boolean|null
  @ApiProperty({type:'boolean',nullable:true,description:'Daily summary email preferences are not stored.'}) dailySummaryEmail!: boolean|null
}

export class WorkspaceDetailResponse extends OrganisationResponse {
  @ApiProperty({type:'string',nullable:true,description:'Country is not currently recorded.'}) country!:string|null
  @ApiProperty({ enum: ['organisation', 'workplace', 'hours', 'employees', 'qr', 'done'] }) onboardingStep!: string
  @ApiProperty({ type: WorkspaceSettingsResponse }) settings!: WorkspaceSettingsResponse
  @ApiProperty({ type: 'string', nullable: true }) industry!: string | null
}

export class AuditLogResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) actorUserId!: string | null
  @ApiProperty() action!: string
  @ApiProperty({ format: 'uuid' }) resourceId!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
}

export class PlanResponse {
  @ApiProperty() id!: string
  @ApiProperty() name!: string
  @ApiProperty({ type: 'integer', minimum: 1, nullable: true }) maxEmployees!: number | null
  @ApiProperty({ type: 'integer', minimum: 1 }) minEmployees!: number
  @ApiProperty({ type: 'number', nullable: true, description: 'Monthly price in whole MWK. The configured minor-unit value is divided by 100; null indicates a plan with no fixed price.' }) monthlyPrice!: number | null
}

export class CredentialsResponse {
  @ApiProperty({ description: 'The active QR credential. Treat as a secret.' }) qrToken!: string
  @ApiPropertyOptional({ description: 'Returned only when the PIN is created or rotated; omitted on ordinary workplace reads.' }) pin?: string
  @ApiProperty({ format: 'date-time' }) updatedAt!: Date
}

export class WorkplaceResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty() name!: string
  @ApiProperty() address!: string
  @ApiProperty({ minimum: -90, maximum: 90 }) latitude!: number
  @ApiProperty({ minimum: -180, maximum: 180 }) longitude!: number
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 1000 }) radiusMeters!: number
  @ApiProperty({ type: 'integer', minimum: 1, maximum: 500 }) maxAccuracyMetres!: number
  @ApiProperty({ type: 'string', enum: ['DEVICE_GEOLOCATION','MANUAL_MAP',null], nullable: true, description: 'Null for a legacy location with unknown provenance.' }) locationSource!: string | null
  @ApiProperty({ type: 'number', nullable: true, description: 'Device-reported uncertainty, in metres. Null for manual and legacy locations.' }) locationAccuracyMetres!: number | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) locationCapturedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) locationConfirmedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true, description: 'Confirming user ID, visible only to organisation owners.' }) locationConfirmedBy!: string | null
  @ApiProperty() timezone!: string
  @ApiProperty({ type: 'integer' }) policyVersion!: number
  @ApiProperty({ enum: ['active', 'inactive'] }) status!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ format: 'date-time' }) updatedAt!: Date
  @ApiProperty({ enum: [true] }) geofenceEnabled!: true
  @ApiProperty({ type: CredentialsResponse, nullable: true }) credentials!: CredentialsResponse | null
}

export class EmployeeResponse {
  @ApiProperty({type:String,nullable:true,readOnly:true,description:'Public reference of the currently approved credential, including during replacement. Null before approval or after revocation.'}) approvedAttendanceDeviceId!:string|null
  @ApiProperty({enum:[...registrationStates],description:'Current device setup or replacement progress, independent of employment status.'}) attendanceRegistrationState!:string
  @ApiProperty({description:'Active linked employee satisfies the current device policy. Workplace, location, schedule and required fresh assertion are checked at submission.'}) attendanceReady!:boolean
  @ApiProperty({type:String,format:'date-time',nullable:true}) replacementRequestedAt!:Date|null
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) membershipId!: string | null
  @ApiProperty() employeeCode!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty({ type: 'string', nullable: true }) phone!: string | null
  @ApiProperty() position!: string
  @ApiProperty({ enum: ['employee', 'supervisor'] }) role!: string
  @ApiProperty({ type: 'string', format: 'date' }) employmentStartDate!: string
  @ApiProperty({ type: 'string', format: 'date', nullable: true }) employmentEndDate!: string | null
  @ApiProperty() status!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ format: 'date-time' }) updatedAt!: Date
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) workplaceId!: string | null
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) scheduleId!: string | null
  @ApiProperty({ type: [String], items: { type: 'string', format: 'uuid' } }) supervisedWorkplaceIds!: string[]
}

export class ScheduleWorkingDayResponse {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 6, description: 'Sunday=0 through Saturday=6.' }) dayOfWeek!: number
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) startTime!: string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) endTime!: string
  @ApiProperty({ description: 'The end time falls on the next local calendar date.' }) endsNextDay!: boolean
  @ApiProperty({ type: 'integer', minimum: 0 }) breakMinutes!: number
}

export class ScheduleResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty() name!: string
  @ApiProperty({ type: [Number], items: { type: 'integer', minimum: 0, maximum: 6 } }) days!: number[]
  @ApiProperty({ type: [ScheduleWorkingDayResponse], description: 'Configured working weekdays and their local hours, sorted Sunday through Saturday. Omitted weekdays are rest days.' })
  workingDays!: ScheduleWorkingDayResponse[]
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Legacy weekly summary. Use workingDays when displaying hours by weekday.' }) startTime!: string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Legacy weekly summary. Use workingDays when displaying hours by weekday.' }) endTime!: string
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 }) graceMinutes!: number
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 240 }) breakMinutes!: number
  @ApiProperty({ enum: [false] }) flexible!: false
  @ApiProperty({ type: 'integer' }) version!: number
  @ApiProperty() status!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
}

export class InvitationPreviewResponse {
  @ApiProperty({format:'uuid'}) organisationId!:string
  @ApiProperty({enum:['optional','required','required_non_backup']}) attendanceSecurity!:string
  @ApiProperty({description:'An unexpired supervised code is available for this invitee. Sign in on the intended attendance device after activation to redeem it.'}) attendanceSetupPending!:boolean
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty() fullName!: string
  @ApiProperty() organisationName!: string
  @ApiProperty({ enum: ['employee', 'supervisor'] }) role!: string
  @ApiProperty({ type: String, format: 'date-time', description: 'Database-clock expiry instant of this invitation.' }) expiresAt!: Date
  @ApiProperty({ type: 'integer', description: 'Nominal validity in hours from issuance.' }) validityHours!: number
  @ApiProperty({ enum: ['pending'], description: 'Preview never consumes the invitation.' }) status!: string
}

export class InvitationStatusResponse {
  @ApiProperty({ enum: ['not_invited','pending','accepted','revoked','expired'] }) status!: string
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) expiresAt!: Date | null
  @ApiProperty({ type: 'integer' }) validityHours!: number
  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Last queueing or provider attempt for this invitation.' }) lastSendingAttemptAt!: Date | null
  @ApiProperty({ enum: ['not_sent','queued','sending','temporary_failure','permanent_failure','exhausted','accepted'] }) deliveryStatus!: string
  @ApiProperty({ type: 'integer' }) attempts!: number
  @ApiProperty({ description: 'SMTP provider accepted the message. This is not recipient delivery confirmation.' }) providerAccepted!: boolean
  @ApiProperty({ description: 'Recipient delivery is only reported when a provider delivery event is available; none is configured.' }) confirmedDelivery!: boolean
  @ApiProperty({ type: String, nullable: true, description: 'Sanitised transport code or SMTP reply, without recipient or message content.' }) failureReason!: string | null
  @ApiProperty({ description: 'Whether an owner may explicitly issue a replacement invitation.' }) resendPermitted!: boolean
}

export class ActivationLinkResponse {
  @ApiProperty({ format: 'uri', description: 'Invitation link; valid for 48 hours.' }) activationLink!: string
}

export class CredentialStatusSummary {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() attendanceDeviceId!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ format: 'uuid' }) employeeId!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty() status!: string
  @ApiProperty() backupEligible!: boolean
  @ApiProperty() backedUp!: boolean
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) approvedAt!: Date | null
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) approvedBy!: string | null
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) revokedAt!: Date | null
  @ApiProperty({ type: String, nullable: true }) revocationReason!: string | null
  @ApiProperty({ type: String, format: 'date-time', nullable: true }) lastVerifiedAt!: Date | null
}

export class AttendanceEventResponse {
  @ApiProperty({ format: 'date-time' }) at!: string
  @ApiProperty({ enum: ['qr', 'pin', 'correction'] }) method!: string
  @ApiProperty({ enum: ['verified', 'corrected'] }) verification!: string
}

export class AttendanceRecordResponse {
  @ApiPropertyOptional({format:'date',description:'Organisation-local shift start date on register and report reads.'}) reportDate?:string
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) plannedShiftId!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ format: 'uuid' }) employeeId!: string
  @ApiProperty({ format: 'uuid' }) workplaceId!: string
  @ApiProperty({ format: 'date' }) date!: string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) scheduledStart!: string
  @ApiProperty({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) scheduledEnd!: string
  @ApiProperty({ type: 'integer', minimum: 0 }) graceMinutes!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) breakMinutes!: number
  @ApiProperty() timezone!: string
  @ApiProperty({ format: 'date-time' }) scheduledStartAt!: string
  @ApiProperty({ format: 'date-time' }) scheduledEndAt!: string
  @ApiProperty({ enum: ['on_time', 'late', 'absent', 'not_checked_in', 'not_due'] }) attendanceStatus!: string
  @ApiProperty({ enum: ['ON_TIME', 'LATE', 'NOT_RECORDED'] }) arrivalStatus!: string
  @ApiProperty({ type: 'string', enum: ['OPEN', 'COMPLETED', 'INCOMPLETE'], nullable: true }) sessionStatus!: string | null
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) grossDurationSeconds!: number | null
  @ApiPropertyOptional({ type: AttendanceEventResponse }) checkIn?: AttendanceEventResponse
  @ApiPropertyOptional({ type: AttendanceEventResponse }) checkOut?: AttendanceEventResponse
}

export class AttendanceReceiptWorkplaceResponse {
  @ApiProperty() name!: string
}

export class AcceptedAttendanceReceiptDataResponse {
  @ApiProperty({ format: 'uuid' }) attemptId!: string
  @ApiProperty({ format: 'uuid' }) attendanceId!: string
  @ApiProperty({ enum: ['CHECK_IN', 'CHECK_OUT'] }) action!: string
  @ApiProperty({ enum: ['ACCEPTED'] }) verificationStatus!: 'ACCEPTED'
  @ApiProperty({ enum: ['QR', 'PIN'] }) method!: string
  @ApiProperty({ type: 'number', minimum: 0 }) distanceMetres!: number
  @ApiProperty({ type: AttendanceReceiptWorkplaceResponse }) workplace!: AttendanceReceiptWorkplaceResponse
  @ApiProperty() timezone!: string
  @ApiProperty({ enum: ['ON_TIME', 'LATE'] }) attendanceStatus!: string
  @ApiProperty({ type: AttendanceRecordResponse }) record!: AttendanceRecordResponse
}

export class AcceptedAttendanceReceiptResponse {
  @ApiProperty({ enum: [true] }) success!: true
  @ApiProperty({ type: AcceptedAttendanceReceiptDataResponse }) data!: AcceptedAttendanceReceiptDataResponse
}

export class AttendanceRejectionErrorResponse {
  @ApiProperty({ enum: [
    'attendance_verification_failed', 'credential_pending', 'credential_revoked', 'device_registration_required',
    'inactive_employee', 'missing_schedule_assignment', 'no_scheduled_shift', 'clock_in_window_not_open', 'clock_in_window_closed',
    'invalid_qr', 'workplace_not_assigned', 'employment_inactive', 'rate_limited', 'invalid_pin',
    'no_open_check_in', 'no_eligible_shift', 'stale_location', 'outside_boundary', 'low_accuracy',
    'invalid_workplace_configuration', 'duplicate_check_in',
  ] })
  code!: string
  @ApiPropertyOptional({description:'Safe explanation; absent on historical receipts.'}) message?:string
  @ApiPropertyOptional({ enum: ['uncertainty_over_limit','boundary_overlap','assertion_required','session_missing','challenge_missing_or_expired','challenge_payload_mismatch',
    'credential_not_found','no_approved_credential','credential_policy_mismatch','user_handle_mismatch','invalid_assertion'],
    description: 'Safe reason detail for low_accuracy or personal credential verification; absent on older receipts.' }) detail?: string
  @ApiProperty() canRetry!: boolean
  @ApiProperty() canRequestCorrection!: boolean
}

export class RejectedAttendanceReceiptResponse {
  @ApiPropertyOptional({format:'uuid',description:'Original submission ID; absent on historical receipts.'}) clientRequestId?:string
  @ApiProperty({ enum: [false] }) success!: false
  @ApiProperty({ format: 'uuid' }) attemptId!: string
  @ApiProperty({ enum: ['REJECTED', 'REVIEW_REQUIRED'] }) verificationStatus!: string
  @ApiProperty({ type: AttendanceRejectionErrorResponse }) error!: AttendanceRejectionErrorResponse
}

export class AttendanceAttemptListItemResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ format: 'uuid' }) employeeId!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) workplaceId!: string | null
  @ApiProperty({ format: 'date-time' }) serverReceivedAt!: Date
  @ApiProperty({ format: 'date-time' }) at!: Date
  @ApiProperty({ enum: ['check_in', 'check_out'] }) action!: string
  @ApiProperty({ type: 'string', nullable: true }) rejectionReason!: string | null
  @ApiProperty({ type: 'string', nullable: true }) reason!: string | null
  @ApiProperty({ type: 'number', nullable: true }) distanceMeters!: number | null
}

export class AttendanceOrganisationContextResponse {
  @ApiProperty({enum:['optional','required','required_non_backup']}) attendanceSecurity!:string
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() name!: string
  @ApiProperty() slug!: string
  @ApiProperty() timezone!: string
  @ApiProperty({ enum: [5] }) pinLength!: 5
  @ApiProperty() allowPinEntry!: boolean
}

export class AttendanceScheduleDayResponse {
  @ApiProperty({ type: 'integer', minimum: 0, maximum: 6, description: 'Weekday of the organisation-local date; Sunday=0 through Saturday=6.' }) dayOfWeek!: number
  @ApiProperty() isRestDay!: boolean
  @ApiProperty({ type: String, nullable: true, pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Local scheduled start, or null on a rest day.' }) startTime!: string | null
  @ApiProperty({ type: String, nullable: true, pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Local scheduled end, or null on a rest day.' }) endTime!: string | null
  @ApiProperty({ description: 'The shift ends on the next local calendar date. False on rest days.' }) endsNextDay!: boolean
}

export class DeviceRegistrationStatusResponse {
  @ApiPropertyOptional({description:'This employee may request first registration without a supervised code.'})
  automaticAvailable?:boolean
  @ApiProperty({ enum: [...deviceRegistrationStatuses], description: 'Authoritative frontend display status.' })
  status!: string
  @ApiProperty({ enum: [...registrationStates], description: 'Granular underlying device registration workflow state.' })
  detail!: string
  @ApiProperty({ enum: ['optional', 'required', 'required_non_backup'] })
  policy!: string
  @ApiProperty()
  deviceRequired!: boolean
  @ApiProperty()
  canClockInWithDevice!: boolean
  @ApiProperty({ type: 'string', nullable: true })
  approvedDeviceReference!: string | null
  @ApiProperty({ type: 'string', nullable: true })
  revocationReason!: string | null
}

export class ClockInEligibilityResponse {
  @ApiProperty()
  eligible!: boolean
  @ApiProperty({ type: 'string', enum: ['CHECK_IN', 'CHECK_OUT'], nullable: true })
  action!: string | null
  @ApiProperty({ type: 'string', nullable: true })
  code!: string | null
  @ApiProperty({ type: 'string', nullable: true })
  message!: string | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  windowOpensAt!: string | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true })
  windowClosesAt!: string | null
}

export class AttendanceContextResponse {
  @ApiProperty({format:'date',description:'Current date in the active workplace or organisation timezone.'}) date!:string
  @ApiProperty({type:[AttendanceRecordResponse]}) records!:AttendanceRecordResponse[]
  @ApiProperty({type:AttendanceRecordResponse,nullable:true}) openSession!:AttendanceRecordResponse|null
  @ApiProperty({ type: EmployeeResponse }) employee!: EmployeeResponse
  @ApiProperty({ type: WorkplaceResponse, nullable: true }) workplace!: WorkplaceResponse | null
  @ApiProperty({ type: ScheduleResponse, nullable: true }) schedule!: ScheduleResponse | null
  @ApiProperty({ type: AttendanceScheduleDayResponse, nullable: true, description: 'Current roster hours for date, independent of attendance records. Null without an active schedule.' })
  scheduleDay!: AttendanceScheduleDayResponse | null
  @ApiProperty({ type: AttendanceOrganisationContextResponse }) organisation!: AttendanceOrganisationContextResponse
  @ApiProperty({ type: [CredentialStatusSummary], description: 'Own personal credential states, newest first. Reviewer internal IDs are omitted.' })
  credentials!: CredentialStatusSummary[]
  @ApiProperty({ type: DeviceRegistrationStatusResponse })
  deviceRegistration!: DeviceRegistrationStatusResponse
  @ApiProperty({ type: ClockInEligibilityResponse })
  clockInEligibility!: ClockInEligibilityResponse
}

export class CorrectionHistoryItemResponse {
  @ApiProperty() action!: string
  @ApiProperty({ format: 'date-time' }) at!: Date
  @ApiProperty({ description: 'Display name of the person who submitted or reviewed the request.' }) actorName!: string
  @ApiPropertyOptional({ type: 'string', nullable: true }) note?: string | null
}

export class CorrectionResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ format: 'uuid' }) employeeId!: string
  @ApiProperty({ format: 'uuid' }) workplaceId!: string
  @ApiProperty({ format: 'uuid' }) plannedShiftId!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) attendanceSessionId!: string | null
  @ApiProperty({ type: 'integer' }) priorVersion!: number
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) originalCheckInAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) originalCheckOutAt!: Date | null
  @ApiProperty({ format: 'uuid' }) requestedBy!: string
  @ApiProperty() type!: string
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) proposedCheckInAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) proposedCheckOutAt!: Date | null
  @ApiProperty() reason!: string
  @ApiProperty({ enum: ['pending', 'approved', 'rejected'] }) status!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) reviewedBy!: string | null
  @ApiProperty({ type: 'string', nullable: true }) reviewComment!: string | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) reviewedAt!: Date | null
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ format: 'date' }) date!: string
  @ApiProperty({ format: 'date-time' }) submittedAt!: Date
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true, description: 'Idempotency key supplied with the submission (body clientRequestId or Idempotency-Key header); null when none was supplied.' }) clientRequestId!: string | null
  @ApiPropertyOptional({ type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) proposedCheckIn?: string
  @ApiPropertyOptional({ type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' }) proposedCheckOut?: string
  @ApiProperty({ type: [CorrectionHistoryItemResponse] }) history!: CorrectionHistoryItemResponse[]
}

export class DashboardSummaryResponse {
  @ApiProperty({ type: 'integer', minimum: 0 }) expected!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) checkedIn!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) onTime!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) late!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) absent!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) overdue!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) notYet!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) working!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) incomplete!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) checkedOut!: number
  @ApiProperty({ type: 'integer', minimum: 0, nullable:true,description:'Sum of completed sessions only; null when none have a measured duration.' }) grossDurationSeconds!: number | null
  @ApiProperty({ type: 'number', nullable: true }) attendancePercent!: number | null
  @ApiProperty({ type: 'number', nullable: true }) punctualityPercent!: number | null
}

export class DashboardTrendResponse extends DashboardSummaryResponse {
  @ApiProperty({ format: 'date' }) date!: string
  @ApiProperty({ format: 'uuid' }) workplaceId!: string
}

export class DashboardRangeResponse {
  @ApiProperty({ format: 'date' }) from!: string
  @ApiProperty({ format: 'date' }) to!: string
  @ApiProperty() timezone!: string
}

export class WorkforceWorkplaceDistributionResponse {
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) workplaceId!: string | null
  @ApiProperty() workplaceName!: string
  @ApiProperty({ type: 'integer', minimum: 0 }) total!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) active!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) invited!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) awaitingActivation!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) deactivated!: number
}

export class WorkforceAnalyticsResponse {
  @ApiProperty({ type: 'integer', minimum: 0 }) total!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) active!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) invited!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) awaitingActivation!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) deactivated!: number
  @ApiProperty({ type: [WorkforceWorkplaceDistributionResponse] }) byWorkplace!: WorkforceWorkplaceDistributionResponse[]
}

export class AttendanceAnalyticsResponse extends DashboardSummaryResponse {
  @ApiProperty({ type: 'integer', minimum: 0 }) scheduledEmployees!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) presentEmployees!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) absentEmployees!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) lateEmployees!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) missingClockOuts!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) missingClockOutEmployees!: number
}

export class AttendanceTrendBucketResponse extends DashboardSummaryResponse {
  @ApiProperty() period!: string
  @ApiProperty({ format: 'date' }) from!: string
  @ApiProperty({ format: 'date' }) to!: string
  @ApiProperty({ type: 'number', nullable: true }) absentPercent!: number | null
  @ApiProperty({ type: 'number', nullable: true }) latePercent!: number | null
  @ApiProperty({ type: 'number', nullable: true }) completedHours!: number | null
  @ApiProperty({ type: 'number', nullable: true }) averageCompletedHours!: number | null
}

export class AttendanceTrendsCollectionResponse {
  @ApiProperty({ type: [AttendanceTrendBucketResponse] }) daily!: AttendanceTrendBucketResponse[]
  @ApiProperty({ type: [AttendanceTrendBucketResponse] }) weekly!: AttendanceTrendBucketResponse[]
  @ApiProperty({ type: [AttendanceTrendBucketResponse] }) monthly!: AttendanceTrendBucketResponse[]
}

export class WorkingHoursSummaryFieldsResponse {
  @ApiProperty({ type: 'integer', minimum: 0 }) completedSessions!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) incompleteSessions!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) openSessions!: number
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) totalCompletedSeconds!: number | null
  @ApiProperty({ type: 'number', nullable: true }) totalCompletedHours!: number | null
  @ApiProperty({ type: 'integer', minimum: 0, nullable: true }) averageCompletedSeconds!: number | null
  @ApiProperty({ type: 'number', nullable: true }) averageCompletedHours!: number | null
}

export class WorkingHoursEmployeeResponse extends WorkingHoursSummaryFieldsResponse {
  @ApiProperty({ format: 'uuid' }) employeeId!: string
  @ApiProperty() employeeCode!: string
  @ApiProperty() fullName!: string
}

export class WorkingHoursWorkplaceResponse extends WorkingHoursSummaryFieldsResponse {
  @ApiProperty({ format: 'uuid' }) workplaceId!: string
  @ApiProperty() workplaceName!: string
}

export class WorkingHoursAnalyticsResponse extends WorkingHoursSummaryFieldsResponse {
  @ApiProperty({ type: [WorkingHoursEmployeeResponse] }) byEmployee!: WorkingHoursEmployeeResponse[]
  @ApiProperty({ type: [WorkingHoursWorkplaceResponse] }) byWorkplace!: WorkingHoursWorkplaceResponse[]
}

export class DashboardAnalyticsResponse {
  @ApiProperty({ type: DashboardRangeResponse }) range!: DashboardRangeResponse
  @ApiProperty({ type: WorkforceAnalyticsResponse }) workforce!: WorkforceAnalyticsResponse
  @ApiProperty({ type: AttendanceAnalyticsResponse }) attendance!: AttendanceAnalyticsResponse
  @ApiProperty({ type: AttendanceTrendsCollectionResponse }) trends!: AttendanceTrendsCollectionResponse
  @ApiProperty({ type: WorkingHoursAnalyticsResponse }) workingHours!: WorkingHoursAnalyticsResponse
}

export class SubscriptionResponse {
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty() planId!: string
  @ApiProperty({ enum: ['trialing', 'active', 'suspended', 'cancelled', 'expired'] }) status!: string
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) trialEndsAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) currentPeriodEnd!: Date | null
  @ApiProperty({ type: 'integer', minimum: 0 }) activeEmployees!: number
  @ApiProperty({ description: 'Whether the plan employee limit applies when creating or reactivating employees. False while the limit is suspended for the free pilot: no EMPLOYEE_LIMIT_REACHED is returned and no allowance or upgrade prompt should be shown. When true, the plan maxEmployees applies (null means unlimited).' }) employeeLimitEnforced!: boolean
}

export class PaymentResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty() organisationName!: string
  @ApiProperty() planId!: string
  @ApiProperty({ type: 'number', minimum: 0, description: 'Payment amount in whole MWK; the stored minor-unit amount is divided by 100.' }) amount!: number
  @ApiProperty({ enum: ['bank_transfer', 'mobile_money_manual'] }) method!: string
  @ApiProperty() reference!: string
  @ApiProperty({ enum: ['awaiting_confirmation', 'confirmed', 'rejected'] }) status!: string
  @ApiProperty({ format: 'date-time' }) submittedAt!: Date
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) reviewedAt!: Date | null
}

export class NotificationResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) organisationId!: string
  @ApiProperty({ format: 'uuid' }) membershipId!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) workplaceId!: string | null
  @ApiPropertyOptional({ format: 'uuid' }) correctionId?: string
  @ApiProperty({ format: 'uuid' }) outboxId!: string
  @ApiProperty() kind!: string
  @ApiProperty() title!: string
  @ApiProperty() body!: string
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) readAt!: Date | null
}

export class PlatformOrganisationResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() name!: string
  @ApiProperty() slug!: string
  @ApiProperty({ format: 'email' }) contactEmail!: string
  @ApiProperty({ format: 'date-time' }) registeredAt!: Date
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) trialEndsAt!: Date | null
  @ApiProperty() planId!: string
  @ApiProperty() status!: string
  @ApiProperty({ type: 'integer', minimum: 0 }) employeeCount!: number
}

export class PlatformHealthServiceResponse {
  @ApiProperty() id!: string
  @ApiProperty() name!: string
  @ApiProperty({ enum: ['operational'] }) state!: 'operational'
}

export class PlatformHealthResponse {
  @ApiProperty({ format: 'date-time' }) checkedAt!: Date
  @ApiProperty({ type: [PlatformHealthServiceResponse] }) services!: PlatformHealthServiceResponse[]
}

export class ExportCreatedResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
}

export class ExportLinkResponse {
  @ApiProperty({ format: 'uri', description: 'A pre-signed download URL valid for 60 seconds.' }) url!: string
}

export class PlatformAdminInvitationPreviewResponse {
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ enum: ['bootstrap', 'invite'] }) kind!: string
  @ApiProperty({ enum: ['pending'] }) status!: string
  @ApiProperty({ format: 'date-time' }) expiresAt!: Date
  @ApiProperty() emailVerified!: boolean
  @ApiProperty() hasExistingAccount!: boolean
  @ApiProperty() mfaEnrolmentStarted!: boolean
}

export class PlatformAdminEnrolmentResponse {
  @ApiProperty({ description: 'Base32 TOTP secret returned once during enrolment; never logged.' }) secret!: string
  @ApiProperty() otpauthUri!: string
  @ApiProperty() issuer!: string
  @ApiProperty({ format: 'email' }) accountName!: string
  @ApiProperty({ format: 'date-time' }) expiresAt!: Date
}

export class PlatformAdminActivatedResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) userId!: string
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ enum: ['ACTIVE'] }) status!: string
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) activatedAt!: Date | null
}

export class PlatformAdminResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'uuid' }) userId!: string
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ enum: ['PENDING', 'ACTIVE', 'INACTIVE'] }) userStatus!: string
  @ApiProperty({ enum: ['PENDING_ENROLMENT', 'ACTIVE', 'SUSPENDED', 'REVOKED'] }) status!: string
  @ApiProperty() mfaEnrolled!: boolean
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) activatedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) revokedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) lastLoginAt!: Date | null
}

export class PlatformAdminInvitationResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ format: 'email' }) email!: string
  @ApiProperty() fullName!: string
  @ApiProperty({ enum: ['bootstrap', 'invite'] }) kind!: string
  @ApiProperty({ enum: ['pending', 'accepted', 'revoked', 'expired'] }) status!: string
  @ApiProperty({ format: 'date-time' }) expiresAt!: Date
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) acceptedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) revokedAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) emailVerifiedAt!: Date | null
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
}

export class PlatformAuthAuditResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) userId!: string | null
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) actorUserId!: string | null
  @ApiProperty({ type: 'string', format: 'uuid', nullable: true }) targetUserId!: string | null
  @ApiProperty() action!: string
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true }) metadata!: Record<string, unknown> | null
  @ApiProperty({ format: 'date-time' }) createdAt!: Date
}

export class PlatformMailFailureSummaryResponse {
  @ApiProperty({ format: 'uuid' }) id!: string
  @ApiProperty() kind!: string
  @ApiProperty({ enum: ['temporary_failure', 'permanent_failure', 'exhausted'] }) status!: string
  @ApiProperty({ type: 'integer' }) attempts!: number
  @ApiProperty({ type: 'string', nullable: true }) reason!: string | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) lastAttemptAt!: Date | null
  @ApiProperty({ type: 'string', format: 'date-time', nullable: true }) nextRetryAt!: Date | null
}

export class PlatformMailStatusResponse {
  @ApiProperty({ type: 'integer', minimum: 0 }) queued!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) sending!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) accepted!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) temporaryFailure!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) permanentFailure!: number
  @ApiProperty({ type: 'integer', minimum: 0 }) exhausted!: number
  @ApiProperty() providerAcceptanceOnly!: boolean
  @ApiProperty() confirmedDeliverySupported!: boolean
  @ApiProperty({ type: [PlatformMailFailureSummaryResponse] }) recentFailures!: PlatformMailFailureSummaryResponse[]
}
