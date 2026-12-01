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

1. **Authenticate:** register, verify the one-time activation token, then login. For a platform administrator, request a current six-digit authenticator code and include it as `otp` on login. Call `GET /auth/me` on app start to restore the user and active memberships.
2. **Choose an organisation:** use `/organisations` and persist only the selected organisation ID/slug as UI preference. The server rechecks membership on every request.
3. **Complete setup:** read `/organisations/{org}` or `/onboarding`; create a workplace, schedule and employee through the corresponding APIs; advance the onboarding step. Resume by reading server state after reload.
4. **Load workspace data:** use the date-range endpoints for attendance and reports. Use role-filtered API results directly; do not broaden access by client-side filters or role flags.
5. **Clock in/out:** load `/attendance/me/today`, gather fresh browser geolocation, generate a stable UUID `clientRequestId`, and submit one attempt. On timeout, query `/attendance/attempts/by-request/{clientRequestId}` before considering another request. Show success only when the receipt has `success: true`.
6. **Resolve problems:** show rejected/review-required attempt results as unverified. A correction request is a separate workflow with a reason and optional proposed local times. Refresh correction state after review.
7. **Use reports and exports:** parse report CSV as a file download. Stored exports require object storage; request an export, then use its short-lived URL promptly.
8. **Handle billing:** display a payment submission as awaiting confirmation. The API records a manual reference and has no payment gateway callback or automatic transfer.

## 5. Date, time and filter handling

For reports, attendance and rejected attempt lists, send both required query values as `YYYY-MM-DD`: `?from=2026-11-01&to=2026-11-30`. Endpoints interpret them as inclusive local work dates in the organisation timezone. The date span may not exceed 366 days. Optional `workplaceId` and `employeeId` filters are UUIDs, but employee and supervisor scopes still apply on the server.

Send correction proposed times as local `HH:mm`; do not convert them to UTC in the browser. Validate correction dates as actual calendar dates as well as matching `YYYY-MM-DD` (the current correction DTO checks the pattern but does not run the shared range-date validator). Schedule times use the same local clock format. Clock attempt `location.capturedAt` is an ISO timestamp with an explicit offset, and the server uses server time for accepted attendance events.

## 6. Error and retry handling

HTTP-level errors use `{ success: false, error: { code, message }, message }`. Branch on HTTP status and `error.code`, and show the safe API message. There is no `fields` object. A network failure has no API envelope. For a write timeout, reconcile state before retrying:

- Attendance attempts are idempotent for the same employee, organisation, `clientRequestId`, and payload. Reusing the ID with changed content returns `409`.
- Payments are deduplicated by payment method and reference.
- Correction submissions and invitation issuance are not idempotent. Check current state before resubmitting; an invitation resend issues a new token and revokes the previous pending token.

The backend sets `Cache-Control: no-store`. Avoid storing confidential employee data in persistent caches. Do not put QR tokens, PINs, reset tokens, invitation tokens or location coordinates in logs or telemetry.

## 7. Contract gaps to account for

- `grossDurationSeconds` and report totals are gross elapsed values; no net duration or break deduction is currently exposed.
- Planned shift rows preserve scheduled snapshots, but shift generation is limited to the current and near-term local dates (plus a prior overnight date). Older date ranges do not synthesize expected/absent rows when no planned shift was materialized.
- Plan `monthlyPrice` and payment `amount` are whole MWK values; the API divides stored minor-unit values by 100. The response omits the currency code, and current seeded plans use MWK.
- The API does not provide an offline clock queue. Keep any unsent offline draft client-side and submit a correction request after reconnecting if the employee requests review.
- Attendance, live, records and timesheets routes are aliases for the same role-scoped record collection. Attendance, punctuality and working-hours report names currently return the same daily summary fields.
- Schedule deletion is an empty `200` response. Do not assume it returns `204`.

