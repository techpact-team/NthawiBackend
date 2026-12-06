# Phase 39A — backend investigation and frontend handover

## Release baseline and production evidence

The clean checkout and remote `release/phase38-backend` both pointed to `084eb9c72120332d050f441205748ec7d684dccc` (backend `v0.2.1`). The remote annotated tag resolves to that commit. [Backend CI](https://github.com/techpact-team/NthawiBackend/actions/runs/47528952554) verified and pushed `ghcr.io/techpact-team/nthawibackend-api:v0.2.1` at `sha256:48fb4f5c2fa07060eb9368840ac7c3f7a0c4e97403c82edb032ccb6caf7f5946`. There is no separate GitHub Release entry for that tag. `release/phase39-backend` was created from this verified commit.

Frontend `v0.2.2` resolves to `8cba11d6979882f9c8635db84a8f0bf539b07d13`. [Frontend CI](https://github.com/techpact-team/NthawiFrontend/actions/runs/47554546696) published `ghcr.io/techpact-team/nthawifrontend-web:v0.2.2` at `sha256:5669144adcc71ab857f783863448f16f8c0b6ba22ddd65befd8d63abc0181e0f`. Its [`source-release.txt`](https://github.com/techpact-team/NthawiFrontend/blob/v0.2.2/docs/contracts/v1/source-release.txt) pins backend **`v0.2.0`** (`c90d7ad7259fcdf27726cb803f3a832a5beba684`). Both files vendored at the frontend tag were compared byte for byte with backend `v0.2.0`: OpenAPI SHA-256 `ad6ea1258ddcacbc313e9a2179fc5750e36fd926a1505b609fa4a105b08c49d7`, types SHA-256 `8720b3a99972b5f02e6c765c0ace224338bf53718bf0fb4de2e8228da7e0966e`. The frontend release consumes `id` as its display reference and infers readiness from `GET /attendance/security/me`; it does not consume the `v0.2.1` Device ID or readiness properties.

On 2026-12-06, `https://api.nthawi.tech/api/v1/health/ready` and its `https://nthawi.tech` proxied equivalent returned `200 {"status":"ok"}`. Unauthenticated GETs to `/api/v1/organisations/phase39-verification/attendance/me/today` and `/attendance/security/me` (under the same organisation prefix) returned `401 UNAUTHENTICATED` at both hosts. These routes exist in both candidate versions, and public health has no version field. GitHub returned zero visible production deployment records and zero runs of `deploy.yml`; manual deployment remains possible. The latest running Hostinger digest and the affected employee's data and request trace were not available. The last confirmed production version remains `v0.2.0`; publication of `v0.2.1` does not establish deployment.

## Findings and corrections

**Your Shift — confirmed contract gap.** Schedules and effective assignments existed in both backend versions. `Employees.save` persists `scheduleId` in a dated `schedule_assignments` row in the employee transaction. The database enforces composite tenant foreign keys, non-overlapping assignment dates and row-level organisation scope. The existing self endpoint retrieved the assigned active schedule, but `Schedules.list` used the first `schedule_days` row's time pair for every weekday, included explicit non-working rows in `days`, and provided no dated rest-day or overnight information. At the reviewed frontend tag, [`components/employee.tsx`](https://github.com/techpact-team/NthawiFrontend/blob/v0.2.2/components/employee.tsx) prefers an attendance record or planned snapshot, then falls back to the weekly summary if today is in `days`. It renders a dash if neither is available. Thus a rest day, missing/inactive assignment or missing snapshot plus unavailable roster data can produce the dash; a valid uniform working day already returned hours in `v0.2.0`. The affected production employee's exact reason remains unverified.

The existing `GET /attendance/me/today` now returns `scheduleDay` for the organisation-local date, independent of planned shifts and clock records. Active schedule responses expose `workingDays` with each working weekday's hours, break and overnight flag. Existing owner schedule writes accept optional per-day overrides; existing uniform requests remain valid. Assignment and roster edits are reflected on the next read; previously materialised shift snapshots retain their original workplace timezone, schedule version and times. Missing, archived or empty schedules yield `schedule: null` and `scheduleDay: null`; an effective stored assignment ID may still exist when the schedule is unusable. A missing day row or explicit `isWorkingDay: false` is a rest day.

**Register Device — version-specific onboarding issue and stale readiness.** The code/redeem/options/verify/review routes used by frontend `v0.2.2` are already present in `v0.2.0`. The reviewed frontend opens `/employee/device-setup` from Home; it calls `POST /registration/options` after the employee enters the code and selects Verify. A click that issues no API request cannot be attributed to that endpoint. However, at `v0.2.0`, `generateRegistration` returned `403` for an invited employee without an active membership, including when the employer attempted code issuance during Add Employee. `v0.2.1` already fixes pre-activation issuance and supplies invitation setup hints, Device IDs, readiness, and explicit employer-initiated replacement. Before activation the code still cannot be redeemed. That version difference explains failed pre-activation issuance **if the running image was `v0.2.0`**; it does not identify the reported Home failure.

At `v0.2.1` an abandoned challenge still counted as `pending_registration` after its bound session was revoked or was too old to finish. Phase 39A only counts challenges tied to a valid, recent ordinary session of the employee. Unusable codes and challenges return a safe error that instructs the employee to obtain a fresh supervised code. Existing registration codes are scoped to one employee and tenant, hashed at rest, expire after five minutes and are consumed atomically with challenge issuance. Verification checks the same session, exact origin and RP ID, the one-use 90-second challenge and authenticator user verification. Failed verification consumes the challenge. The pending credential is owned by that employee and organisation; independent employer approval and replacement use employee locks and database constraints (including at most one approved credential). Approval of a replacement and revocation of the old key are atomic. The public `NTW-` reference never authenticates a clock request and does not identify unique physical hardware. Authenticator backup eligibility, QR/PIN, GPS/geofence, idempotency, revocation and correction/review enforcement remain in the existing attendance flow.

## Frontend contract

Use [OpenAPI](openapi.v1.json) and [generated TypeScript](../src/generated/api-types.ts) from the implementation commit. All paths below are under `/api/v1`; `{org}` is a slug or UUID. Use the ordinary `ws_session` cookie (`credentials: 'include'`) and the same-origin proxy. Writes use `X-Nthawi-Request: 1`, exact configured browser `Origin`, and `Content-Type: application/json` when sending JSON. Invitation preview/accept and login do not need a session; they still require the write header and origin.

| Method and path | Actor, body and success response |
|---|---|
| `POST /auth/invitation` | Invitee `{token}` → `200` invitation preview including `organisationId`, `attendanceSecurity`, `attendanceSetupPending` |
| `POST /auth/accept-invitation` | Invitee `{token,password}` → `204`; attendance code is separate |
| `POST /auth/login` | `{email,password}` → `200` identity and memberships, sets `ws_session` |
| `GET /organisations/{org}/attendance/me/today` | Active linked employee, no body → `200` `AttendanceContextResponse` |
| `GET /organisations/{org}/schedules` | Role-scoped membership, no body → `200` `ScheduleResponse[]` |
| `POST /organisations/{org}/schedules` / `PUT /organisations/{org}/schedules/{id}` | Owner, `ScheduleInput` → `201` / `200` `ScheduleResponse` |
| `DELETE /organisations/{org}/schedules/{id}` | Owner, no body → empty `200` when no current/future assignment remains |
| `POST /organisations/{org}/employees` / `PUT /organisations/{org}/employees/{id}` | Owner, `EmployeeInput` including nullable `scheduleId` → `201` / `200` `EmployeeResponse` |
| `POST /organisations/{org}/attendance/security/employees/{id}/registration-code` | Independent owner or delegated workplace-scoped supervisor. `{identityVerified:true,replaceExisting?:boolean}` → `201 {registrationCode,expiresAt}`. `{id}` is employee UUID. |
| `DELETE /organisations/{org}/attendance/security/employees/{id}/registration-code` | Same authority, no body → `204` cancels uncompleted setup; existing approved key stays usable |
| `GET /organisations/{org}/attendance/security/me` | Active linked employee, no body → `200 PersonalCredentialStatus[]` for that employee |
| `POST /organisations/{org}/attendance/security/registration/options` | Active linked employee with login less than five minutes old, `{registrationCode}` (22 base64url characters) → `201 RegistrationOptions` |
| `POST /organisations/{org}/attendance/security/registration` | Same recent session, base64url `{id,clientDataJSON,attestationObject}` (`id` is WebAuthn `rawId`) → `201 PersonalCredentialStatus` with `status:"pending"` |
| `GET /organisations/{org}/attendance/security/credentials` | Owner or delegated supervisor, no body → `200 PersonalCredentialStatus[]` in scope |
| `POST /organisations/{org}/attendance/security/credentials/{id}/review` | Independent owner or delegated supervisor, `{decision,reason?}` → `201 PersonalCredentialStatus`. `decision`: `approve`, `reject` or `revoke`. Review `{id}` is a credential record UUID. Revoke requires `reason`: `lost`, `damaged`, `compromised` or `employer_decision`. |
| `POST /organisations/{org}/attendance/security/replacement-requests` | Employee with prior approved/revoked key, no body → `204`; request does not grant permission |

For `RegistrationOptions`, decode `challenge`, `user.id` and `excludeCredentials[].id` from base64url before `navigator.credentials.create`. Pass through the server's `timeout`, `rp`, `pubKeyCredParams`, `attestation`, `authenticatorSelection` and `hints`. Run the browser ceremony on the intended device in a secure context on `APP_ORIGIN`. Keep the activation token and the employer's code separate. Use the returned credential `id` for review and `attendanceDeviceId` for display. For attendance assertions and the exact attempt/receipt payload, use the [attendance API contract](api-contract.md#personal-attendance-credentials).

For Home, use `date`, `organisation.timezone`, `schedule.name` and `scheduleDay`. For the weekly schedule, take `schedule.workingDays` (Sunday `0` through Saturday `6`), not the legacy summary pair. Preserve `records` and `openSession` as separate attendance data; use the latter for an eligible ongoing checkout. For schedule writes, send `{name,days,startTime,endTime,graceMinutes,breakMinutes,flexible?,dayOverrides?}`. For example, `days:[1,2,3,4,5]` with default `08:00`–`17:00` and `dayOverrides:[{dayOfWeek:5,startTime:"21:30",endTime:"05:15",breakMinutes:15}]` retains default hours Monday through Thursday and gives Friday an overnight shift. For employee writes use `{fullName,employeeCode,email,position,role,phone?,workplaceId?,scheduleId?}`; send the chosen schedule UUID or `null` to remove the assignment.

In the frontend, carry the new properties through `lib/api/services/attendance.ts` and `lib/api/services/workforce.ts`. Update Home/My Schedule in `components/employee.tsx` and render readiness and the Device ID in `components/device-registration.tsx`. Link Register Device to the setup screen, show the code requirement or safe API error there, and call registration options only after the employee submits an employer-issued code.

### Representative responses

`GET /attendance/me/today`, relevant fields from a working day without a clock record:

```json
{
  "date": "2026-12-07",
  "organisation": { "timezone": "Africa/Blantyre", "attendanceSecurity": "required" },
  "schedule": {
    "name": "Office hours",
    "workingDays": [
      { "dayOfWeek": 1, "startTime": "08:00", "endTime": "17:00", "endsNextDay": false, "breakMinutes": 30 },
      { "dayOfWeek": 5, "startTime": "21:30", "endTime": "05:15", "endsNextDay": true, "breakMinutes": 15 }
    ]
  },
  "scheduleDay": { "dayOfWeek": 1, "isRestDay": false, "startTime": "08:00", "endTime": "17:00", "endsNextDay": false },
  "records": [],
  "openSession": null
}
```

Missing assignment: `{"employee":{"scheduleId":null},"schedule":null,"scheduleDay":null}`. Rest day with an active assignment: `{"scheduleDay":{"dayOfWeek":0,"isRestDay":true,"startTime":null,"endTime":null,"endsNextDay":false}}`.

Read these fields from `/attendance/me/today.employee` at sign-in and after registration, review, revocation or replacement. Revalidate them while waiting for approval. `attendanceReady` is independent of setup progress: optional policy can be ready without a device and replacement can be pending while the old approved device remains usable. A ready response does not confirm this browser holds that credential or eliminate the clock-in checks.

| `attendanceRegistrationState` | Meaning and UI |
|---|---|
| `not_registered` | No live enrolment or prior usable credential. With enforced policy and `attendanceReady:false`, supervised setup is required. With optional policy, offer setup without blocking clocking. |
| `pending_registration` | Live code or live ceremony exists. Enter the employer's code or complete the ceremony already started in its original session. |
| `pending_approval` | Verified credential waits for independent review. Do not start setup again. |
| `registered_and_approved` | Approved credential meets the current policy. Show readiness and public reference. |
| `revoked` | Previously approved credential was revoked. Offer supervised replacement. |
| `replacement_required` | Replacement requested or the available key fails the current policy/review requirements. Arrange supervised setup; read `attendanceReady` for the old key's current eligibility. |

Eligibility and progress examples for an enforced policy (employee fields). With no live code or setup, the employee fields indicate that registration is required:

```json
{"attendanceRegistrationState":"not_registered","attendanceReady":false,"approvedAttendanceDeviceId":null}
```

```json
{"attendanceRegistrationState":"pending_registration","attendanceReady":false,"approvedAttendanceDeviceId":null}
```
```json
{"attendanceRegistrationState":"pending_approval","attendanceReady":false,"approvedAttendanceDeviceId":null}
```
```json
{"attendanceRegistrationState":"registered_and_approved","attendanceReady":true,"approvedAttendanceDeviceId":"NTW-12345678-1234-4123-8123-123456789ABC"}
```

Example `201` from registration; after approval the same `id` and `attendanceDeviceId` are returned with `status:"approved"` and populated `approvedAt` and `approvedBy`:

```json
{
  "id": "621e4e84-773d-4e2e-9505-33f38e46c7c0",
  "organisationId": "248351b4-1551-4700-922f-2d8b97c74cae",
  "employeeId": "f03c354b-ef6c-4086-afb3-9e5d00851105",
  "attendanceDeviceId": "NTW-12345678-1234-4123-8123-123456789ABC",
  "status": "pending",
  "backupEligible": false,
  "backedUp": false,
  "createdAt": "2026-12-07T06:10:00.000Z",
  "approvedAt": null,
  "approvedBy": null,
  "lastVerifiedAt": null,
  "revokedAt": null,
  "revocationReason": null
}
```

Example registration failure, HTTP `403`:

```json
{
  "success": false,
  "error": {
    "code": "INVALID_REGISTRATION_CODE",
    "message": "The registration code is invalid or no longer available. Ask your employer for a fresh code."
  },
  "message": "The registration code is invalid or no longer available. Ask your employer for a fresh code.",
  "requestId": "54fb8d30-58f2-4f49-9b13-820b0c2c698f"
}
```

| Status / code | Handling |
|---|---|
| `400 INVALID_INPUT` | Correct the request (for example, malformed code, missing fields or invalid decision). |
| `401 UNAUTHENTICATED` / `SESSION_EXPIRED` | Sign in again. |
| `403 RECENT_LOGIN_REQUIRED` | Sign in again, then redeem an unused valid code or get a new one if the ceremony already started. |
| `403 INVALID_REGISTRATION_CODE` | Invalid, expired, used, cancelled or outside the employee's scope. Ask employer for a fresh code. |
| `403 REGISTRATION_CHALLENGE_INVALID` / `INVALID_REGISTRATION_RESPONSE` | Challenge unusable or verification failed. Ask for a fresh code and restart on the intended device. |
| `403 FORBIDDEN` / `404 NOT_FOUND` | Check origin/header, active membership/employee link and role or the visible resource; do not retry with another employee's identifiers. |
| `409 REPLACEMENT_REQUEST_REQUIRED` | Use the employee replacement request or explicit employer replacement after identity verification. |
| `409 BACKUP_ELIGIBLE_CREDENTIAL` | Authenticator cannot meet the organisation's non-backup policy. Arrange a policy-compatible supervised replacement. |
| `409 SUPERVISED_REGISTRATION_REQUIRED` | Legacy pending enrolment cannot be approved; enrol again using the supervised flow. |
| `409 CREDENTIAL_STATE_CONFLICT` | Refresh enrolment status before attempting another decision or replacement. |
| `429 RATE_LIMITED` | Wait; options allow 12 attempts per account per 15 minutes, replacement requests allow six. Get a fresh code when needed. |

Capture the HTTP status, safe error code and `X-Request-Id` for support. Re-read employee/credential status after a lost completion response before restarting; an already-verified credential can be waiting for approval.

## Changes, verification and release sequence

- Implementation: `backend/src/modules/schedules/schedules.module.ts`, `backend/src/modules/attendance/attendance.module.ts`, `backend/src/modules/attendance/employee-readiness.ts`, `backend/src/common/api-contract.dto.ts`, `backend/src/common/api-error.ts`.
- Contract and handover: `backend/docs/openapi.v1.json`, `backend/src/generated/api-types.ts`, `backend/docs/api-contract.md`, `backend/docs/frontend-integration.md`, this report.
- Tests: `backend/test/employee-data.integration.spec.ts`, `backend/test/device-registration.integration.spec.ts`, `backend/test/openapi.contract.spec.ts`.
- Database: no new migration. Install existing migrations through `202612050001_attendance_device_reference` when upgrading from `v0.2.0`. That migration adds immutable, unique display references and preserves existing keys, approvals, policies and attendance data. The organisation/date relationships and weekday fields already existed.

Implementation commit (code, contract and tests): `28922e714ea586a9647715fc11b32d144fce41a0`; this report is added in the following documentation commit on the same branch. Required for the refreshed frontend contract: the Phase 39A backend release built from the implementation commit, proposed tag **backend `v0.2.2`**. Backend `v0.2.1` is the minimum for pre-activation code issuance, Device IDs and baseline readiness; it does not provide `scheduleDay` or `workingDays`. Frontend `v0.2.2` is a separately versioned release that can continue using the overlapping endpoints and fields while the frontend handover is integrated.

Contract SHA-256: `18106d537183fafd146639d64e15da40f82bb2fe7ba9a915df86cc79e54a6fe8` (OpenAPI) and `4a913b5d8b9173f54c207061a8fc6b98ac64545366221384275c17c5dd10940c` (TypeScript).

| Verification | Result |
|---|---|
| `pnpm lint`, `pnpm typecheck`, production TypeScript build | Passed |
| `pnpm test` | 51 passed across 9 suites |
| `pnpm --dir backend openapi` and `contract:check` | Regenerated both artifacts; 6 checks passed with all 84 operations matching Nest metadata |
| `pnpm --dir backend test:integration` in the reviewed production image against isolated PostgreSQL 16.9 / PostGIS 3.5.2 and Mailpit | 14 suites, 26 tests passed in 55 s |
| Fresh isolated migration and `backend/test/phase37-upgrade.sh` | All 14 migrations deployed on PostgreSQL 16.9 / PostGIS 3.5.2; Phase 36 and `v0.2.0` fixtures preserved policy, approvals and signed checkout across the upgrade |
| Production container build and local smoke | Passed against the isolated DB: health and plans `200`, protected reads `401` without a session, production Swagger `404` |
| Production and full dependency audits | Passed at `low` |
| Production Compose/Caddy and backup/restore | Passed in published `v0.2.1` CI. Production Compose with synthetic settings and local shell syntax checks for release, backup and role scripts also passed. |

Targeted coverage checks no-workplace roster retrieval, a timezone with a date different from UTC, weekday overrides, overnight and rest days, invalid overrides, archive/missing assignments and foreign-tenant denial. Device coverage checks pre-activation issuance, denied early redemption, single use, stale-session recovery, reading without a ceremony, review and readiness across logins, revocation and replacement, and denial of another employee's credentials. Physical-device and authenticated production smoke remain rollout checks.

1. Record the currently running API image digest and migration history through the Hostinger operator; map the digest to its verified release. Capture the affected employee's response state and the button's request status/request ID in a permitted session to close the production incident.
2. Back up and verify recovery. Rehearse the chosen release and its migration on an isolated restored copy. Keep the reviewed previous compatible digest for application rollback.
3. After release approval, publish the reviewed backend commit through the existing tag build and obtain its immutable digest. Retain the current compatible frontend digest for the API-first step. The [deployment workflow](../../.github/workflows/deploy.yml) accepts frontend images under `ghcr.io/techpact-team/nthawibackend-web`; the frontend CI publishes under `ghcr.io/techpact-team/nthawifrontend-web`. If the reviewed frontend digest is stored only under the latter package, use the installed, reviewed [operator release script](../infrastructure/scripts/release.sh) with both digests, or align the workflow/package through a separate approved deployment change. The script migrates before replacing the API and checks HTTPS for API, web and admin. For installations already on `v0.2.1`, the Device ID migration should already be recorded.
4. Verify health through both hosts, then smoke-test with a designated employee and employer: working/rest/overnight roster, re-login, code redemption and employer approval, revocation/replacement and attendance with the assigned credential. Test on the supported mobile browsers, including the PWA context. Pin the frontend to the implementation commit and roll out its updated UI after the backend contract is live.

No container publication, release tag, Hostinger deployment or production database changes were made in Phase 39A.
