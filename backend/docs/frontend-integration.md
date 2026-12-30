# Frontend connection guide

This guide targets the current Nthawi API v1 implementation. Use the checked-in [OpenAPI document](./openapi.v1.json) as the source for endpoint details and the generated [TypeScript API types](../src/generated/api-types.ts) for compile-time request and response shapes.

From the repository root, `pnpm --dir backend openapi` rebuilds the Nest application, exports the spec from its route/decorator metadata, and regenerates TypeScript types. `pnpm --dir backend contract:check` verifies route coverage and contract completeness.

## 1. Configure the API origin

Prefer a same-origin reverse proxy and use `/api/v1` as the browser base URL. For direct development, use an API origin such as `http://localhost:3001/api/v1` and set backend `APP_ORIGIN` to the frontend origin, such as `http://localhost:3000`.

The backend CORS policy allows credentialed calls from that exact origin. For unrelated production sites, proxy `/api/v1` through the frontend’s site so the browser can send the `SameSite=Strict` session cookie.

## 2. Use the session cookie

Set `credentials: 'include'` on every request. Login sets the `HttpOnly` `ws_session` cookie; the browser stores and sends it. Frontend code must not read the cookie or place a session token in local storage, URLs, logs, analytics or error reports.

Every `POST`, `PUT`, `PATCH` and `DELETE` request must send `X-Nthawi-Request: 1`. The API also accepts legacy `X-WorkSure-Request: 1`, but new clients should use the Nthawi header. Browsers supply the `Origin` header on writes; the origin must match backend `APP_ORIGIN`.

```ts
const apiBase = '/api/v1'

async function apiFetch(path: string, init: RequestInit = {}) {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers)
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    headers.set('X-Nthawi-Request', '1')
  }

  const response = await fetch(`${apiBase}${path}`, {
    ...init,
    method,
    headers,
    credentials: 'include',
  })
  if (response.status === 204 || (response.status === 200 && !response.headers.get('content-type')?.includes('json'))) {
    return { response, data: undefined }
  }

  const data: unknown = await response.json().catch(() => undefined)
  if (!response.ok) {
    const payload = data as { error?: { code?: string; message?: string }; message?: string } | undefined
    throw new ApiError(response.status, payload?.error?.code ?? 'NETWORK_OR_SERVER_ERROR', payload?.error?.message ?? payload?.message ?? 'The request could not be completed.')
  }
  return { response, data }
}

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}
```

The schedule archive endpoint returns an empty `200`, while the documented logout and other no-content actions return `204`. Treat both as responses without a body. CSV report downloads use `text/csv`; read `response.blob()` for those routes instead of parsing JSON.

## 3. Consume generated types

The generator exports `components`, `operations`, and `paths`, derived from the checked-in OpenAPI document. Operation request and response types are indexed by the Swagger operation ID.

```ts
import type { components, operations } from './generated/api-types'

type LoginRequest = operations['AuthController_login']['requestBody']['content']['application/json']
type SessionDescription = operations['AuthController_login']['responses']['200']['content']['application/json']
type AttendanceAttempt = operations['AttendanceController_submit']['requestBody']['content']['application/json']
type AttendanceReceipt = operations['AttendanceController_submit']['responses']['201']['content']['application/json']
type AttendanceRecord = components['schemas']['AttendanceRecordResponse']
```

For a regenerated client, use the OpenAPI path types or regenerate from `openapi.v1.json`; do not duplicate request DTOs manually. In OpenAPI, attendance attempt receipts are a union of accepted and rejected receipts. A rejected receipt is still a successful HTTP response and must be handled as a business outcome.

## 4. Recommended application sequence

1. **Authenticate ordinary users:** register, verify the one-time activation token, then call `/auth/login`; restore identity and memberships with `/auth/me`. Platform administrators sign in only from the dedicated admin origin through `/platform/auth/login` with password and current TOTP, then restore that separate session through `/platform/auth/me`. An OTP on ordinary `/auth/login` never creates an admin session.
2. **Choose an organisation:** use `/organisations` and persist only the selected organisation ID/slug as UI preference. The server rechecks membership on every request.
3. **Complete setup:** read `/organisations/{org}` or `/onboarding`; create a workplace, schedule and employee through the corresponding APIs; advance the onboarding step. Resume by reading server state after reload.
4. **Load workspace data:** use the date-range endpoints for attendance and reports. Use role-filtered API results directly; do not broaden access by client-side filters or role flags.
5. **Clock in/out:** load `/attendance/me/today`, gather fresh browser geolocation, generate a stable UUID `clientRequestId`, and submit one attempt. On timeout, query `/attendance/attempts/by-request/{clientRequestId}` before considering another request. Show success only when the receipt has `success: true`.
6. **Resolve problems:** show rejected/review-required attempt results as unverified. A correction request is a separate workflow with a reason and optional proposed local times. Refresh correction state after review.
7. **Use reports and exports:** parse report CSV as a file download. Stored exports require object storage; request an export, then use its short-lived URL promptly.
8. **Handle billing:** display a payment submission as awaiting confirmation. The API records a manual reference and has no payment gateway callback or automatic transfer.

### Selecting a workplace or attendance location

- **Workplace:** start with no selection. Do not save a map’s initial centre or fallback coordinates. Show the chosen point, radius and uncertainty limit to the owner before confirmation. For a deliberate map selection send `locationSource: "MANUAL_MAP"`; never fabricate GPS evidence for it. For a device fix send `locationSource: "DEVICE_GEOLOCATION"`, `locationAccuracyMetres: position.coords.accuracy` and `locationCapturedAt: new Date(position.timestamp).toISOString()`. Send numeric `latitude` and `longitude` in either case. On `PUT`, supply a source only for a deliberate confirmation; an unchanged location does not require recapture for an unrelated edit.
- **Clock attempt:** acquire location only on user action in a secure context with permission. Request a fresh high-accuracy estimate (`enableHighAccuracy: true`, `maximumAge: 0`, bounded timeout). The frontend acquisition guard should reject a fix that is already stale when selected; it may be stricter than the server policy. The backend independently compares the original `position.timestamp` with PostgreSQL’s request receipt time and allows up to 120 seconds old or 30 seconds ahead. GPS acquisition, QR scanning, slow-device work, network transit and request processing all consume that server window. Keep the selected fix’s original timestamp; never replace it with submission time. If it expires before receipt, reacquire and use a new request UUID. If comparing several estimates, select the freshest sufficiently accurate fix, preferring smaller uncertainty among comparable readings. Stop acquisition when selected, cancelled or timed out. Submit just `{latitude, longitude, accuracyMetres, capturedAt}` in `location` for either QR or PIN. On denial or timeout, offer a retry or correction; never substitute a map pin.
- **Feedback:** `stale_location`: reacquire/check device clock. `low_accuracy` with `detail: "uncertainty_over_limit"`: seek a clearer signal with lower reported accuracy. `low_accuracy` with `detail: "boundary_overlap"`: move farther inside the workplace and reacquire. `outside_boundary`: check the selected workplace and physical position. `invalid_workplace_configuration`: ask the owner to check the workplace boundary and credentials; employee retries cannot repair it. Do not expand the radius to make an attempt succeed. Display confirmed attendance only for `success: true`. Retry the same payload with the same UUID; a new reading requires a new UUID. See the [API contract](api-contract.md#attendance-attempts-and-corrections) for exact limits and statuses.

### Personal attendance credentials

**Employer onboarding** (paths below are relative to `/api/v1/organisations/{org}` unless otherwise stated):

1. `POST /employees` saves the invited employee and queues their invitation. Use the returned employee `id` for setup. “Set up later” needs no extra request; never retry employee creation because device setup failed.
2. For supervised enrollment or replacement, after verifying the employee in person, `POST /attendance/security/employees/{id}/registration-code` with `{"identityVerified":true}`. This works before or after activation. Show the returned `registrationCode` in person as text or a QR containing only the code, until `expiresAt`; keep it separate from the activation link. On expiry issue another code for the same employee. To cancel setup, `DELETE` the code endpoint.
3. The employee previews their invitation via `POST /api/v1/auth/invitation` with `{token}`: `organisationId`, `attendanceSecurity`, `attendanceSetupPending`, `expiresAt`, `validityHours` and `status` tell the UI whether to offer setup after activation. Preview is safe to repeat and does not consume the link; `INVITATION_EXPIRED`, `INVITATION_REVOKED` and `INVITATION_ALREADY_USED` are distinct errors. `POST /api/v1/auth/accept-invitation` with `{token,password}` returns `204` and consumes the token atomically; it does not require the device code. Owners can read delivery state with `GET /organisations/{org}/employees/{id}/invitation`. On the intended attendance device, sign in and proceed from the employee context. Never run the employee's browser ceremony in the employer's session.
4. With a login less than five minutes old, check `automaticAvailable` on `GET /attendance/security/status`. When true, offer **Register this device** and call `POST /attendance/security/registration/automatic` without a body on that action. Otherwise use `POST /attendance/security/registration/options` with `{registrationCode}` after supervised issuance. Decode the base64url `challenge`, `user.id` and `excludeCredentials[].id` to `Uint8Array`, then call `navigator.credentials.create({publicKey})`. `POST /attendance/security/registration` with base64url `{id,clientDataJSON,attestationObject}` (`id` is the authenticator's `rawId`). A verified registration returns `201`, `status:"pending"`, `id` (review UUID) and `attendanceDeviceId` (display reference). If the ceremony expires or the employee cannot finish, retain the employee and resume with a fresh supervised code.
5. An owner or delegated, in-scope supervisor reviews `GET /attendance/security/credentials`, then posts `{"decision":"approve"}` to `/attendance/security/credentials/{id}/review` using the **review UUID**. For employer-initiated replacement use step 2 with `{"identityVerified":true,"replaceExisting":true}`. An employee can alternatively request replacement with `POST /attendance/security/replacement-requests`. The old approved credential remains usable under the current policy until replacement approval revokes it atomically; for a lost or compromised key, revoke it immediately with a reason. Refresh the profile and history after review.

**Before clock-in:** read `GET /attendance/me/today`. The same fields are on the employer’s employee list/detail responses. Display `employee.status` separately. Use `employee.attendanceRegistrationState` for setup progress:

| Value | Meaning / UI action |
|---|---|
| `not_registered` | No current setup or approved key. Offer code-free registration when available, otherwise supervised setup. Rejected-only history is available in `/attendance/security/me`. |
| `pending_registration` | A live code or enrolment challenge exists. An issued challenge can only be completed in the same recent login session; restart automatic registration if eligible or ask for a fresh supervised code. |
| `pending_approval` | Verified credential awaits independent approval. |
| `registered_and_approved` | Approved credential meets the current policy. |
| `revoked` | Previously approved credential was revoked; arrange replacement. |
| `replacement_required` | Replacement requested, or current pending/approved credential cannot be used or approved under the current policy. Arrange supervised setup. |

`employee.attendanceReady` is the server's account/device-policy check. An active employee at an `optional` organisation can be ready without a device. During replacement the employee can be ready using the still-approved key. A `true` value does not prove the current browser holds the key or that today's shift, site proof and GPS checks will pass. Where present, show `employee.approvedAttendanceDeviceId`. `GET /attendance/me/today` now also returns `credentials[]` with each credential's immutable `attendanceDeviceId`, including pending and revoked entries, so the clock screen does not need a second context transaction; `GET /attendance/security/me` remains available for compatibility. This `NTW-` reference identifies a Nthawi registration; do not send it as an assertion, registration code or `rawId`. It cannot establish handset ownership or reveal other credentials on the same phone.

For online check-in, call `POST /attendance/security/check-in/start` with the request ID, action and credential while finding the location. Reuse the same fields for the final attempt. See the [API contract](./api-contract.md) for the 45-second window.

For either secured clock action, collect QR/PIN and a fresh GPS fix first. POST `{clientRequestId,action,credential,location}` to `/attendance/security/assertion/options`. Decode `challenge` and `allowCredentials[].id` and call `navigator.credentials.get({publicKey})`. Add `assertion: {id,clientDataJSON,authenticatorData,signature}` (base64url, `id` from `rawId`; omit a null `userHandle`) to that same payload and submit `/attendance/attempts`. Check `success` on the `201` receipt. On a lost response query `/attendance/attempts/by-request/{clientRequestId}` or retry the identical signed submission. Reacquire a fix, new UUID and challenge after rejection; modifying any bound field invalidates the old challenge.

`required_non_backup` only accepts credentials reported as not backup-eligible. Passkeys may sync between devices; this policy does not prove a unique physical phone. For a lost or unsupported device, enroll a replacement for employer approval or use a `credential_exception` correction with proposed local times and a reason. An owner or workplace-scoped supervisor must approve it with a review note; the system records a correction event and does not silently bypass an enforced policy. WebAuthn user verification is performed by the authenticator; the server stores public keys and counters, not biometric templates.

### Employee data and report consistency

`/attendance/me/today` and `/attendance/me/history` are scoped to the authenticated employee membership and organisation. Their record rows, employer attendance lists, dashboard summary, reports and CSV export come from the same planned shifts and attendance sessions. Use `reportDate` for organisation-local grouping and preserve `checkIn.at`/`checkOut.at` as instants. Incomplete sessions have no checkout and `grossDurationSeconds: null`; an empty duration total is `null`, while a measured zero remains `0`. A missing workplace, schedule, country, organisation GPS setting or notification preference is `null`; an empty list is an actual empty result. Show API errors distinctly from both null data and empty collections.

Use `/attendance/me/today.date` and `.organisation.timezone` for the employee dashboard’s local date. Render assigned hours from `.scheduleDay` and the name from `.schedule.name`. `scheduleDay: null` means no available active schedule; an object with `isRestDay: true` means an assigned schedule has no hours on that weekday. `endsNextDay: true` means the end time falls on the next local date. Use `schedule.workingDays` for the weekly timetable. These are current roster settings, independent of `records` and `openSession`, which retain planned snapshots, clock events, and their own workplace timezone. Use `openSession` for an ongoing checkout, including a previous day’s overnight shift.

The platform administrator UI must use the separate `ws_admin_session` managed by the browser. It is `HttpOnly`; do not copy it into local storage or send it to ordinary endpoints. Deploy the administrator application at the exact configured `ADMIN_ORIGIN`, call `https://api.nthawi.tech/api/v1/platform/...` with `credentials: 'include'`, and send `X-Nthawi-Request: 1` plus the admin page’s `Origin` on writes. Ordinary app requests continue using `APP_ORIGIN` and `ws_session`.

## 5. Date, time and filter handling

For reports, attendance and rejected attempt lists, send both required query values as `YYYY-MM-DD`: `?from=2026-11-01&to=2026-11-30`. Endpoints interpret them as inclusive local work dates in the organisation timezone. The date span may not exceed 366 days. Optional `workplaceId` and `employeeId` filters are UUIDs, but employee and supervisor scopes still apply on the server.

Send correction proposed times as local `HH:mm`; do not convert them to UTC in the browser. Validate correction dates as actual calendar dates as well as matching `YYYY-MM-DD` (the current correction DTO checks the pattern but does not run the shared range-date validator). Schedule times use the same local clock format. Clock attempt `location.capturedAt` is an ISO timestamp with an explicit offset, and the server uses server time for accepted attendance events.

## 6. Error and retry handling

HTTP-level errors use `{ success: false, error: { code, message }, message, requestId }`, with the same identifier in `X-Request-Id`. Branch on HTTP status and `error.code`, show the safe API message, and include the request ID in support diagnostics. There is no `fields` object. A network failure has no API envelope. For a write timeout, reconcile state before retrying:

- Attendance attempts are idempotent for the same employee, organisation, `clientRequestId`, and payload. Reusing the ID with changed content returns `409`.
- Payments are deduplicated by payment method and reference.
- Correction submissions and explicit invitation resend are not idempotent. Check current state before resubmitting; an explicit email resend issues a new token and revokes previous outstanding invitations, whereas generating a shareable activation link or editing ordinary employee profile details preserves valid invitations. Acceptance revokes alternative outstanding links, and email delivery retries reuse the original invitation token.

The backend sets `Cache-Control: no-store`. Avoid storing confidential employee data in persistent caches. Do not put QR tokens, PINs, reset tokens, invitation tokens or location coordinates in logs or telemetry.

## 7. Contract gaps to account for

- `grossDurationSeconds` and report totals are gross elapsed values; no net duration or break deduction is currently exposed.
- Planned shift rows preserve scheduled snapshots, but shift generation is limited to the current and near-term local dates (plus a prior overnight date). Older date ranges do not synthesize expected/absent rows when no planned shift was materialized.
- Plan `monthlyPrice` and payment `amount` are whole MWK values; the API divides stored minor-unit values by 100. The response omits the currency code, and current seeded plans use MWK.
- The API does not provide an offline clock queue. Keep any unsent offline draft client-side and submit a correction request after reconnecting if the employee requests review.
- Attendance, live, records and timesheets routes are aliases for the same role-scoped record collection. Attendance, punctuality and working-hours report names currently return the same daily summary fields.
- Schedule deletion is an empty `200` response. Do not assume it returns `204`.
