# Phase 40A — attendance performance and invitation email reliability

## Baseline and scope

The branch was created from the verified Phase 39 implementation `28922e7` (tag `v0.2.2`, tip `c8fe8ee`). The published image digests and the running Hostinger deployment could not be inspected from this environment; the previous Phase 39A report states that the last confirmed production API was `v0.2.0`, and publication of a newer image does not establish deployment. Production was **not** changed by this work: no image was built or pushed, no tag or release was published, and no deployment or production database change was made.

Tests used a disposable `postgis/postgis:16-3.5` database (`nthawi_phase40b_test`) and Mailpit from the existing Compose file. Both a fresh installation (all 15 migrations) and an upgrade from the 14-migration Phase 39 schema were applied successfully.

## Confirmed root causes

### Attendance latency

Profiling and code tracing of the full attempt lifecycle found redundant work, not a slow distance calculation:

- A QR/PIN clock action ran roughly 24–27 SQL statements inside the attempt transaction after a separate challenge transaction of about 11–13 statements and a rate-limit write. Each authenticated request also spent an extra transaction resolving the tenant.
- The QR token digest and workplace lookup were resolved twice; the active workplace credential was read twice; `clock_timestamp()` was a separate round trip; and the employee/policy lock fetched only four fields.
- PIN verification ran argon2 in both the challenge request and the attempt request. The challenge already binds the exact QR/PIN, location, action and request ID, so the second verification only added CPU and duplicate guess-counter work.
- `GET /attendance/me/today` fetched the organisation three times, the clock twice and the employee twice, and the client needed a second transaction (`/attendance/security/me`) for credential state.
- `Tenants.run` loaded every active membership of the user before re-reading the chosen one under a lock.
- There were no indexes for attempt history by employee, planned-shift CHECK_IN lookup, session duplicate checks or credential status ordering. The existing `ST_Distance` expression is a constant calculation (previously measured at 0.058 ms) and a spatial index would not help it.
- No per-operation timing existed, so the cost could not be attributed. No external HTTP/geocoding calls were present in the request path.

### Invitation expiry

The implemented and documented validity was already **48 hours** for both emailed (`M`) and owner-shared (`S`) invitations; email verification and password reset use separate 30-minute `auth_tokens`, and device registration codes use five minutes. The reported "premature expiry" was therefore not a wrong TTL constant. Contributing causes found in code:

- Every resend, every ordinary `PUT` of an invited employee and reactivation revoked all pending invitations and issued a new token without an explicit user action. A delivered email could therefore point at a revoked token long before 48 hours elapsed.
- Expiry was written and checked with the Node clock while enforcement and other security flows use the PostgreSQL clock. Host clock skew or a wall-clock jump could make a link expire early or remain usable too long.
- Expired, revoked, used, wrong-password and wrong-identity cases all returned the same generic `400`, and preview did not expose `expiresAt`, so clients could not distinguish them. Rate limits on repeated link opening (429) could be mistaken for expiry.
- No test asserted the 48-hour value, expiry enforcement or that preview does not consume the token.

### Email delivery

The encrypted `auth_mail` queue and in-process interval processor existed, but:

- SMTP failures were caught without the error, job ID, recipient or provider response; exhaustion was only a count and rows were deleted after 24 hours.
- `sendMail` results (`accepted`, `pending`, `rejected`, provider message ID) were discarded. Provider acceptance was treated as final delivery and deferrals/bounces were invisible.
- Connection/greeting/socket timeouts were passed as Nodemailer *message defaults* (the second argument) rather than transport options, so a blackholed host could stall the single job for minutes.
- SMTP was validated syntactically at startup but never contacted; health checks and CI smoke tests never sent mail, so a broken provider, blocked port or bad sender could coexist with a healthy API.
- There was no queue status, no idempotency key, no retry classification and no status mirrored back to the invitation.
- Emails were plain text only, had no validity statement or fallback instructions, and used a non-FQDN message-ID domain.
- Production SMTP settings live in `/etc/nthawi/production.env` and could not be audited here. Mailpit is absent from `compose.production.yml` (correct), but a copied development URL would fail silently. SPF/DKIM/DMARC state is provider/DNS configuration outside the repository and was not verified.

## Changes implemented

- `backend/src/common/timing.ts` — opt-in (`NTHAWI_ATTENDANCE_PROFILE=1`) stage profiler logging only stage names and elapsed milliseconds.
- `backend/src/modules/attendance/credentials.ts` — one locked query resolving QR/PIN credential, site policy, timezone-local date and current assignment; PIN directory scans remain forbidden.
- `backend/src/modules/attendance/attendance.service.ts` — database instant folded into the employee lock; one site resolution; no duplicate credential read; no second PIN hash for challenge-bound attempts; reconciliation update only on check-out; stage timing.
- `backend/src/modules/attendance/personal-credentials.ts` — challenge issuance uses the same single site resolution and binding; no duplicated credential validation.
- `backend/src/modules/attendance/attendance.module.ts` — context endpoint reuses one organisation/date/clock query and one period for records, and returns `credentials[]` so the clock screen needs one tenant transaction instead of two.
- `backend/src/database/tenant.ts`, `backend/src/database/database.module.ts` — targeted membership lookup, one lock on the membership row (avoids multi-table lock-order deadlocks) and one explicit transaction wait policy for all interactive transactions.
- `backend/src/modules/workforce/invitations.service.ts` — database-clock 48-hour issuance and enforcement, atomic single-use consumption, `INVITATION_EXPIRED`/`REVOKED`/`ALREADY_USED`/`INVITATION_INVALID` errors, non-consuming preview with `expiresAt`, professional HTML and plain-text invitation email with activation button, validity and fallback instructions, and an owner-facing status projection.
- `backend/src/modules/workforce/employees.service.ts` — unrelated employee edits no longer rotate a live invitation; resend remains explicit.
- `backend/src/modules/auth/mail.ts` — durable `auth_mail` statuses, bounded retries with backoff, 4xx vs 5xx classification, sanitised provider codes, provider message IDs, idempotent enqueue, batched tenant-mirrored invitation status, recovery of abandoned `sending` rows, correct Nodemailer transport timeouts and optional SMTP probe (`NTHAWI_MAIL_PROBE=1`).
- `backend/src/common/api-contract.dto.ts`, `workforce.module.ts`, `api-error.ts`, generated OpenAPI/types — new invitation status/preview fields, new owner endpoint, attendee credentials in context, 85 documented operations.
- `backend/prisma/migrations/202612070001_phase40_reliability/migration.sql` — additive columns/indexes only.
- Tests: `phase40-invitation.integration.spec.ts`, `phase40-mail.integration.spec.ts`, extended `performance.integration.spec.ts`, contract count 85.

Security rules were preserved: server-side GPS freshness (120 s / +30 s), accuracy/geofence inequalities, WebAuthn origin/RP/UV, challenge binding and one-use consumption, employer-approved device policy, QR/PIN validation, tenant isolation, idempotency and duplicate prevention. No cached/IP/fabricated location is used.

## Measured performance (local, 8 samples, isolated PostgreSQL 16/PostGIS)

Paired runs before and after on the same host:

| Endpoint | Before p50 / p95 (ms) | After p50 / p95 (ms) |
|---|---|---|
| `GET /attendance/me/today` | 184.78 / 276.56 | 123.23 / 219.81 |
| `GET /auth/me` | 61.58 / 2183.85 (outlier) | 51.58 / 207.77 |
| `POST /attendance/attempts` (QR, first genuine + replays) | 80.01 / 294.50 | 79.97 / 282.97 |
| `GET /dashboard/summary` | 90.43 / 137.46 | 86.98 / 168.34 |
| `GET /reports/attendance` | 86.45 / 154.85 | 90.84 / 504.51 |

A later full-suite run (higher host load) recorded attendance attempt p50 85.71 / p95 330.44 ms and context p50 203.66 / p95 564.94 ms. With profiling enabled, a representative context request spent 2–9 ms in the combined metadata query, 14–31 ms in employee/readiness retrieval, 15–38 ms in records, 5–10 ms in the open-session read and 3–10 ms in credentials. The proposed sub-500 ms backend target was met for the measured attempt path, but these are localhost microbenchmarks on a small fixture, not a production capacity claim. The QR path does not exercise the removed duplicate PIN/WebAuthn work, so its before/after numbers are close; that benefit is structural and was verified by the existing signed-attempt regression suite.

## Email delivery evidence

- Local Mailpit: invitation message delivered after enqueue; subject contained the organisation name, body contained the employee name, purpose, `48 hours`, `Activate account`, the `/invitation?token=` URL and fallback wording; both HTML with a button/link and plain text were present. The queue row moved to `accepted` with a provider message ID, and the owner status endpoint reported `providerAccepted: true` with `confirmedDelivery: false`.
- Controlled SMTP stub: a 4xx DATA reply produced `temporary_failure` with `SMTP_450` and a retry; a 5xx reply produced `permanent_failure` with `SMTP_550`; the encrypted payload (and therefore the token inside) was byte-identical across retries; two enqueues with the same idempotency key produced one row; a stale `sending` row was recovered on the next tick.
- Existing identity/Mailpit lifecycle, outbox retry and WebAuthn attendance suites still pass. Production-provider delivery to controlled inboxes, provider bounces/deferrals and SPF/DKIM/DMARC alignment remain operator release gates and were not exercised here.

## Migration requirements

Apply `202612070001_phase40_reliability` with the migration role **before** starting the updated API. It adds columns to `auth_mail` and `invitations` and four btree indexes; it rewrites no data, changes no RLS policies or grants, and is safe to roll forward from the Phase 39 schema. The runtime role's existing table grants cover the new columns. Do not edit or reverse applied migrations.

## API contract and verification

Contract: 85 operations. SHA-256 `E4DD273B4C0B117986E6739EF201FDCB01D181CDF993F3D6AA383BCB44149BCA` (`docs/openapi.v1.json`) and `24BFA139DE7F1AB15416BD9576CE8984409DE9559FB11FA0187807C5C4740DED` (`src/generated/api-types.ts`).

- `pnpm lint`, `pnpm typecheck`, production TypeScript build — passed.
- `pnpm test` — 9 suites / 51 tests passed.
- `pnpm contract:check` — 6 checks passed; 85 operations match Nest metadata.
- `pnpm test:integration` — 16 suites / 30 tests passed on isolated PostgreSQL 16/PostGIS 3.5 and Mailpit, including expired/revoked/used invitations, concurrent activation, resend policy, Mailpit content, failure classification, duplicate prevention and restart recovery.
- Fresh installation and Phase 39 upgrade — all 15 migrations applied successfully.

## Release sequence

1. Verify the running API image digest and migration history through the operator; map the digest to a verified release. This phase does not change that mapping.
2. Back up and rehearse the additive migration on an isolated restored copy, keeping the previous compatible digest for rollback.
3. After approval, publish the reviewed implementation commit through the existing tag build and obtain its immutable digest; configure a real authenticated SMTP provider with SPF/DKIM/DMARC-aligned `MAIL_FROM`, outbound 465/587 access and provider bounce monitoring. `APP_ORIGIN` must be the production frontend origin.
4. Deploy, then send a controlled invitation to a test inbox and confirm provider acceptance, link origin, preview/accept and retry status through the owner invitation endpoint. Verify attendance with a designated employee on the supported mobile browsers and repeat the physical-device checks from Phase 37/39.

Implementation commit: `449258b3c04154985b8b0d37a5a8204075963669`.
