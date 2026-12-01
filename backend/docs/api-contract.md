# Integration contract

## Connecting a browser client

Use `/api/v1` via a same-origin reverse proxy, or an absolute base URL such as `http://localhost:3001/api/v1`. Set the server's `APP_ORIGIN` to the browser origin, including its scheme and port, with no trailing slash. This is also the origin used for activation, invitation and password reset links.

Send `credentials: 'include'` on requests. For `POST`, `PUT`, `PATCH` and `DELETE`, send `X-Nthawi-Request: 1`; existing clients may continue sending `X-WorkSure-Request: 1`. The server checks the browser's `Origin` on writes and permits credentialed CORS from `APP_ORIGIN`. Login sets the HTTP-only `ws_session` cookie scoped to `/api/v1` (`Secure` in production, `SameSite=Strict`). For direct requests, serve the frontend and API on the same site, e.g. `https://app.example.com` and `https://api.example.com`. For unrelated sites, proxy `/api/v1` through the frontend origin so the browser can send the cookie.

Non-production route reference: `/api/v1/docs` (interactive) or `/api/v1/docs-json` (OpenAPI).

| Resource under base URL | Reads and writes |
|---|---|
| `/auth/register`, `/auth/verify-email`, `/auth/login`, `/auth/logout`, `/auth/me` | Register (202), activate by email, then sign in. `GET /auth/me` returns the session and memberships, or 401 without a valid session. |
| `/auth/forgot-password`, `/auth/reset-password`, `/auth/invitation`, `/auth/accept-invitation` | Request and consume recovery links, look up and accept invitations. |
| `/plans` | Authoritative public plan catalogue, including allowances and monthly amounts. |
| `/organisations/:slug`, `…/onboarding` | Read organisation, patch settings/details and persist setup step. Resume from server state. |
| `…/employees`, `…/workplaces`, `…/schedules` | List/create/update; employee access and invitations, credential rotation and schedule deletion have explicit operations. Preserve old attendance. Redact credentials except for owners. |
| `…/attendance`, `…/attendance-attempts`, `…/corrections` | Inclusive `from`/`to` local dates; review pending corrections with a decision and optional note. Return history and original-value snapshots. |
| `…/notifications`, `…/subscription`, `…/payments` | Role-scoped notifications/read state, subscription and manual payment references. Submission means **awaiting confirmation**. |
| `…/attendance/me/today`, `…/attendance/me/history`, `…/corrections/me` | Personal work context, attendance and corrections within the selected organisation. |
| `…/attendance/attempts`, `…/attendance/attempts/by-request/:id` | Submit a clock attempt with a client request ID, or retrieve its receipt after a timeout. A rejected attempt is not a confirmed clock event. |
| `/platform/organisations`, `/platform/payments`, `/platform/health` | Platform administration, manual payment review and service health. |

**Responses:** JSON for reads/returned entities, 204 for no-content writes. Expected error shape: `{message?: string, fields?: Record<string,string>}` with a meaningful HTTP status. `message` and field messages must be safe end-user copy. No stack traces, database errors, or authentication secrets. The client maps network/timeout errors to plain language. Do not silently fall back to samples.

## Attendance and audit assumptions

- Store UTC instants; a shift belongs to its start date in the organisation’s IANA timezone. An overnight end is on the next day. A late arrival is after start plus grace. Without a check-in a person is overdue during the shift, absent only after it ends.
- Record-based history uses snapshotted shift times. Expected days with no record use the currently assigned schedule. A production service needs effective-dated roster history for historical absences following reassignments.
- Completed hours deduct the scheduled unpaid break only when gross duration exceeds five hours. Running shifts show elapsed time, missing check-outs have no completed duration. An open shift becomes a missing check-out 90 minutes after scheduled end. Summary totals count completed hours only.
- Validate active membership, assigned workplace, credential, GPS accuracy, boundary and action ordering on the server. Use server time for confirmed events. Browser geolocation is evidence, not proof against spoofing. Apply per-identity PIN limits and enforce organisation/employee/shift uniqueness transactionally.
- A disconnected, already-open clock can save a review draft containing only action and device time under the signed-in employee/organisation. No QR, PIN or coordinates are stored. Reconnect and choose **Send for review**; this creates a correction, never a verified event. On an ambiguous online timeout, inspect history before retrying. Reloading offline shows a generic fallback, not confidential cached shifts.
- Successful review must atomically preserve the original, append the reviewer/time/note and update the record. Reject repeated decisions. Servers should deduplicate retried writes (attendance, corrections, payments, invitations) and enforce assignment, plan allowance, date validity and cross-tenant constraints on every operation.

Manual payment confirmation does not initiate a transfer. There is no PayChangu integration.
