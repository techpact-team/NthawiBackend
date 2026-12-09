# Implementation verification ledger

## 0 — Inspected
See `backend-implementation-plan.md` for routes, models, conflicts, infrastructure and dependency order. No code or schema was migrated from the fixture adapter.

## 1 — Foundation verified locally
- Files: `backend/{src,prisma,scripts,test}`, pnpm workspace/lockfile, package-specific TypeScript and lint configs, `backend/compose.yml`, `backend/infrastructure/docker`, `backend/.env.example`, frontend development rewrite and HTTP adapter.
- Migration `202611270001_foundation` applied by `worksure_migrate` on a fresh isolated PostgreSQL 16/PostGIS database. Nest startup verified `worksure_app` privileges and extension availability.
- `GET /api/v1/health/live`, `/health/ready`; non-production `/docs` and `/docs-json`. Validated environment, origin + custom-header CSRF barrier, body limits, safe errors, correlation IDs, allowlisted structured logs.
- Jest configuration **5 passed**; real Supertest/DB checks **3 passed**. API lint, typecheck, build and web typecheck passed. No tenant-owned tables in this migration.
- Next dependency: verified identity and revocable sessions. A Compose config or local database check is not a production deployment or restore test.

## 2 — Identity
- `src/modules/auth`, `common/secrets.ts`, mail container and `202611270002_identity`: normalised global users, Argon2id, hashed single-use tokens, encrypted mail queue, Passport cookie sessions, expiry/revocation, IP and email throttles, activation, recovery/reset and account deactivation. Admin provisioning requires a verified account and externally enrolled TOTP; replay counter advanced in login transaction.
- `/auth/register`, `/verify-email`, `/login`, `/me`, `/logout`, `/forgot-password`, `/reset-password`, `/deactivate` (all under `/api/v1/auth` except as shown by controller).
- Build, lint and API typecheck passed. Real HTTP/DB/Mailpit identity lifecycle test passed, including blocked pending login, delivered activation/reset, token reuse rejection, reset/logout invalidation. Four integration tests passed including foundation. SMTP delivery is at-least-once; exhausted jobs require operator attention. Production SMTP and MFA provisioning drill outstanding.
- Tenant creation, memberships and resource access depend on phase 3; invitations on phase 4.

## 3 — Tenant foundation
- `database/tenant.ts`, organisations module and migration `202611270003_tenants`. Authenticated slug/UUID resolution, transaction-local discovery, locked membership/role recheck, FORCE RLS, composite keys, append-only runtime audit grants. Registration creates owner membership, trial and audit atomically. Five product plans are the only seeded data.
- Organisation list/create/detail/edit, audit and plans endpoints; live account forms now use `/auth`. Root lint, API/web TypeScript checks passed. All five real integration tests passed, including two workspaces alternated over **one pooled connection**, a denied cross-tenant write, transaction rollback and empty unscoped reads.
- Discovery exposes only the user's own active memberships and matching workspace metadata. Platform and job access require separate capabilities.

## 4–5 — Workforce and scheduling
- `modules/workforce`, `modules/schedules`, migrations `004_workforce`, `005_shifts`. Employee CRUD/lifecycle, one-use email invitations, owner-shared links for existing verified accounts, scoped supervisor directories, site policy configuration, encrypted QR reprints, one-time peppered PIN issuance and rotation, assignments/quotas and overnight shift snapshots. API follows the existing adapter's list/POST/PUT/status and credential routes. Schedules archive rather than delete.
- Real DB integration passed for employee activation, replay rejection, credential redaction, concurrent Micro quota and independent membership after deactivation. Extended test passed for idempotent generation, Blantyre overnight conversion and immutable snapshots after editing hours. Migrations, typecheck and workforce lint verified.
- Effective intervals use inclusive local dates. Existing planned shifts (including tomorrow if generated already) are preserved; edits affect the next unmaterialised date. Job scans only workspace IDs, each write runs in a scoped transaction. Fixed rosters only. Owner-shared links cannot establish ownership of an unverified global email.

## 27 — Backend reliability and security hardening

### Confirmed risks in the starting implementation

- Authenticated attendance requests could load a user's password hash and encrypted platform MFA secret through the session relation even though authorization only needs account/admin status. Session activity writes had no optimistic guard against overwriting concurrent revocation.
- Password reset/activation did Argon2 work before establishing that a token remained live and single-use. Concurrent recovery issuance did not lock the user row.
- Production Compose did not reserve the Caddy peer address. The API had no explicit Express `trust proxy` policy, so client-IP throttling could not safely distinguish forwarded values. Trusting a hop count or all forwarded headers would have enabled spoofing.
- Attendance submit read employee eligibility before its lock, and checkout read an open session without locking it against maintenance reconciliation. PIN logic was coupled directly to the attendance workflow.
- Recurring tenant jobs could overlap in a single process; one tenant failure aborted the rest of a scheduler sweep. Location retention enumerated only active organisations, leaving old GPS coordinates in suspended/cancelled workspaces.
- Mail delivery attempts had no connection timeouts or structured failure signals. Exhausted mail and notification jobs had limited operator visibility.

### Changes implemented

- Hardened session cookie configuration, set a 12-hour cookie/session lifetime in one place, selected only the session identity fields used at authorization, and made session activity refresh conditional on the read timestamp and an unrevoked row.
- Locked users for recovery issuance and consumed live token records under the user lock before committing password changes. Expired/consumed tokens are rejected before expensive hashing; concurrent single-use attempts remain atomic. MFA login is tested for replay rejection. Added operator-only provisioning/rotation with a new-secret check and session revocation.
- Added exact-IP, immediate-peer-only Express proxy trust. Production Compose connects API and Caddy to an isolated proxy network, PostgreSQL to a data network, and reserves the Caddy IP. Default development behavior trusts no forwarding headers. The Origin and `X-Nthawi-Request` write checks remain unchanged.
- Moved QR/PIN credential resolution and PIN verification into a focused credential module. Attendance now locks the active employee before eligibility/idempotency reads and locks the open check-out session. Same employee submissions serialize before recording; the unique request key and fingerprint distinguish replay from conflicting reuse.
- Added shared sanitised structured logging, explicit database availability-to-503 mapping, single-process overlap guards, per-tenant fault isolation, mail SMTP timeouts and retry/exhaustion signals. SMTP acceptance is recorded as acceptance only; no delivery guarantee is claimed.
- Added migration `202612020001_retention_directory`, which exposes only inactive organisation UUIDs to the runtime role through a restricted security-definer function. Each cleanup still uses a scoped transaction and existing FORCE RLS. No existing migration was edited.
- Reduced duplicate local-date and employee/workplace/schedule reads in the attendance context path while retaining role and tenant scoping. No endpoint or response changes were introduced.
- Added regressions for trusted proxies, session cookies, service error statuses, scheduled-job overlap/failure isolation, inactive-organisation location scrubbing, lifecycle/session revocation, TOTP replay/rotation, and a reproducible local latency workload.

### Verification evidence

- Baseline was taken at the pre-phase source revision `38303c5` in a detached temporary worktree. It used unique disposable Docker Compose project `nthawi-p27-72dc09`, PostgreSQL 16/PostGIS on local port 56748 and Mailpit on 56749/56750. No development/production database was used. Baseline migrations: 8 current. Baseline unit tests: 4 suites / 22 tests passed. Baseline integration tests: 8 suites / 12 tests passed.
- The additive ninth migration was applied to that same isolated database; `pnpm --dir backend migrate` reported success. A new retention integration assertion exercises redaction in an inactive workspace under the restricted runtime role.
- Reproducible request benchmark: `backend/test/performance.integration.spec.ts`, 8 sequential HTTP samples per route against one generated employee/workplace/schedule fixture. Serial baseline → updated p50/p95 (milliseconds): login 238.85/248.95 → 97.17/128.23; auth `/me` 41.69/65.09 → 20.25/29.28; attendance context 75.18/114.26 → 35.34/72.00; dashboard summary 50.30/86.49 → 39.79/53.50; attendance report 53.46/102.14 → 25.62/27.59; CSV export 55.05/63.99 → 25.14/26.44. Argon2 login and all local request timing vary with host load; this microbenchmark is a local comparison, not a production capacity claim. Dashboard/report rows are intentionally minimal, so no speculative indexes were added.
- Compose configuration was checked locally for service profiles, API/Caddy/database network separation, fixed trusted-peer alignment and secret mount configuration. CI deployment verification was extended to assert these isolation properties and the new migration count.

Final verification on this worktree:

- `pnpm --dir backend lint` — passed.
- `pnpm --dir backend typecheck` — passed.
- `pnpm --dir backend build` — passed.
- `pnpm --dir backend test` — 7 suites / 38 tests passed.
- `pnpm --dir backend contract:check` — 1 suite / 6 checks passed; all 68 operations remain documented.
- `pnpm --dir backend test:integration` — 10 suites / 14 tests passed against the isolated PostgreSQL 16/PostGIS and Mailpit services. Includes actual HTTP schema validation, concurrent/replayed attendance submissions, cross-tenant controls, token single-use/session expiry/revocation, MFA replay and rotation, inactive-location cleanup, notification interruption rollback/retry, overnight shift behavior and transaction rollback. This run and all fixture data used only `nthawi_phase27_test`.
- `pnpm audit --prod --audit-level low` and `pnpm audit --audit-level low` — both passed with no known vulnerabilities reported by the registry at the time of the run.
- Production API Docker image `nthawi-api:phase27-verified` built successfully. Container smoke checks returned readiness 200, liveness 200, five plans, unauthenticated `/auth/me` 401, and disabled production `/docs-json` 404. The container was removed after the smoke run.
- Migration command confirmed all 9 migrations applied and no pending migrations. The integration database was disposable and torn down after verification. No production deployment or frontend code was changed.

### Remaining limitations

- Rate-limit buckets are PostgreSQL-backed and correctness-safe, but requests entering through a shared Vercel/CDN egress address can share an IP bucket. Email throttling is also enforced. Confirm the actual deployed proxy path and observed source IPs before choosing operator tuning.
- SMTP/provider acceptance is not recipient delivery confirmation; production bounce processing and alert wiring remain operator/provider work. Outbox retries are bounded and deduplicated, but SMTP delivery is necessarily at-least-once across the send/ack interruption window.
- Location retention runs on a five-minute process interval and can be temporarily unavailable during a sustained outage; repeated interval sweeps are idempotent. The seven-day rollback window of the existing backups can contain previously retained coordinates.
- Performance figures are localhost measurements on one small fixture; multi-tenant production workload and device/network latency remain unmeasured.
- Scheduled overlap guards are process-local. Existing row locks, unique constraints, `SKIP LOCKED`, and idempotent generators protect repeated/cross-process processing, but a multi-replica production topology has not been deployed or load-tested. The supported release configuration remains a single API instance.
- Real Brevo/provider delivery, provider bounce handling, VPS proxy source-IP behavior, production MFA recovery/rotation, and an operator restore drill were not exercised in this local phase. Mailpit verified local acceptance only. The CI workflow's backup restore scenario was not run separately in this worktree.
- Phase 29 Kiosk Mode is not implemented. The attendance credential path is isolated for future work, but kiosk authorization, device enrollment and acceptance criteria remain unverified.

## 35A — Workplace location and attendance verification

**Assessment.** The existing owner and tenant checks, metre-based PostGIS distance, uncertainty-circle inequalities, server clock, attempt snapshots and coordinate retention were already suitable. The original workplace writer could save `(0, 0)` and had no way to distinguish a confirmed map selection from a GPS reading. The original attempt DTO accepted nested arrays and ISO date forms outside the JavaScript timestamp parser's supported format. Both low-accuracy outcomes used the same code without a way to distinguish boundary overlap. That last issue called for better feedback, not different acceptance thresholds.

**Changes.** Creation and boundary edits are now explicit owner confirmations on the existing endpoints. The site update and its coordinate-free audit entry commit together. Migration `202612020002_workplace_location_confirmation` adds nullable source, device accuracy/time and confirmation time/user to `workplaces`; a composite foreign key scopes the confirming member to the organisation. Apply the migration with the migration login and cut over workplace writers together. A real legacy point remains usable with unknown provenance; a legacy placeholder cannot verify attendance. No historic attempt, receipt, event or session is recomputed.

QR and PIN still enter one attendance engine. The active site's policy is read under a shared lock in one query; credential rotation and location updates take a conflicting lock. A missing active credential on an assigned PIN site produces a durable `invalid_workplace_configuration` review receipt. Location validation accepts one selected fix; capture time is evidence, and the event time comes from PostgreSQL. Both low-accuracy paths reuse `low_accuracy`, with `uncertainty_over_limit` for A > M and `boundary_overlap` when the uncertainty circle crosses R. Employee clock-in context shows coordinates and boundary; workplace provenance stays owner-only on reads. The [API contract](api-contract.md#attendance-attempts-and-corrections) lists the exact freshness limits, inequalities and receipt codes. The [frontend guide](frontend-integration.md#selecting-a-workplace-or-attendance-location) covers owner confirmation, one-shot acquisition and retry semantics.

**Verification.** Migration `202612020002_workplace_location_confirmation` applied to a fresh isolated PostgreSQL 16.9/PostGIS 3.5.2 database; `prisma migrate status` reported all 10 migrations current. Lint, typecheck and the production Docker build passed. Unit tests: 7 suites / 43 tests passed. Contract check: 1 suite / 6 checks passed, with all 68 operations documented. The first integration attempt found and corrected a fixture that used a membership before creating it. The final complete integration run passed 11 suites / 16 tests in 71.32 seconds. The clock tests include simultaneous attempts, replay, a cross-antimeridian accepted fix with a measured nonzero distance, a known site with no active credential, stale/future/invalid readings, historical-record preservation after relocation, and cross-organisation denials.

**Performance and limits.** On the isolated PostgreSQL 16.9/PostGIS 3.5.2 database, two synthetic points across the antimeridian measured 32.41719264 metres. `EXPLAIN (ANALYZE, BUFFERS)` of the warm, parameterised distance query showed one `Result` row, no table scan and 0.058 ms execution time. This measures the distance calculation only. The site is already identified by credential and ID; a spatial search index would not serve this query. The backend cannot verify that the device was physically present or that its reported uncertainty is accurate. There is no radius adjustment, background tracking or Kiosk Mode.

## 35C.1 — Backend integration hardening

### Retention migration assessment

Migration `202612020001_retention_directory` creates only `ws_retention_directory()`. It adds no tables, columns, indexes, constraints or row policies. The function is `SECURITY DEFINER`, returns UUIDs for organisations whose status is not `ACTIVE`, fixes `search_path` to `pg_catalog,public`, and qualifies the organisation table. It revokes function execution from `PUBLIC` and grants it to `worksure_app`. It makes no new table or schema grants to the runtime role.

The directory lets the existing five-minute retention job continue processing suspended and cancelled organisations. The job enters each organisation through the existing scoped transaction and FORCE RLS policies, closes missing sessions, and clears old attempt latitude/longitude under `LOCATION_RETENTION_DAYS` (default 14). A stale `OPEN` session in a suspended or cancelled organisation can therefore become `INCOMPLETE` on the next sweep, as it can for an active organisation. The function itself changes no business rows and does not delete attendance history or workplace coordinates. Suspended and cancelled organisations therefore continue the same attendance-coordinate retention schedule as active organisations.

The runtime role can call the function and learn opaque UUIDs for inactive organisations. It cannot read rows from an unscoped organisation query, create objects in `public`, update attendance attempts generally, or delete audit records. Direct role checks on the upgraded database confirmed those limits; `PUBLIC` cannot call the function. This UUID disclosure is the function's narrow runtime capability and should be revisited if retention moves to a dedicated worker role. No privilege escalation or cross-tenant data write was observed.

A structured-log probe found that `pin` and `qrToken` values were not covered by the shared redaction rules, even though generic `token` and coordinate fields were. The logger now redacts PINs, QR credentials, credential objects and nested location objects, including request-body paths. A regression test inspects the emitted JSON and confirms synthetic credentials and coordinates do not appear.

The migration is additive and does not rewrite stored data. If deployment stops after this migration, the existing application schema remains usable. Keep the migration history intact; do not edit either applied migration. Recovery is to restore or redeploy a reviewed application against the additive schema. A database restore can bring back location data that was redacted after that backup. Do not return to an old workplace writer once location confirmation is enabled, because that writer cannot keep confirmation metadata in step with changed coordinates.

### Existing database upgrade evidence

An isolated PostgreSQL 16/PostGIS 3.5 database was created in the disposable `nthawi-35c1-verify` Compose project. The exact original eight migration directories were copied to a temporary migration directory and applied first. The fixture then included two organisations (one suspended), four memberships (owners, supervisor and employee), one active employee, three legacy workplaces (valid points and `(0,0)` placeholder), two credentials, supervisor and employee workplace assignments, a schedule/day/assignment, a planned shift, two attendance attempts/events, one completed session, one pending correction and two audit records. All fixture values were synthetic.

Before the new migrations, a canonical JSON snapshot was captured for organisations, memberships, employees, workplaces (excluding the five new columns), credentials, assignments, schedules, planned shifts, attempts, events, sessions, corrections and audit logs. After applying `202612020001_retention_directory` and `202612020002_workplace_location_confirmation`, Prisma reported all 10 migrations current. The before and after snapshots were byte-identical after canonical JSON serialization: SHA-256 `311037ea8e525812532c7c4e94cfcdbb1580b5013861a3b6cfcf3b3c29af4564`. Both legacy workplace rows retained their exact coordinates and had null source, accuracy, capture time, confirmation time and confirmer. Foreign-key and check constraints accepted the existing relationships.

Separate SQL assertions confirmed that `(0,0)` cannot be written as a confirmed location, a confirmer belonging to a different organisation is rejected, the retention directory returns only the suspended fixture UUID, and a runtime-role query of organisations without tenant context returns zero rows. Fresh migration deployment also succeeded on an empty isolated PostgreSQL 16/PostGIS database and reported 10 migrations current.

### Compatibility and timing

Legacy valid workplace coordinates remain usable with unknown provenance. A legacy placeholder returns `invalid_workplace_configuration` for attendance. Owners can explicitly reconfirm a legacy point with either `MANUAL_MAP` or fresh `DEVICE_GEOLOCATION`; the latter stores the original device timestamp and accuracy. A rejected confirmation returns `400 INVALID_INPUT` and leaves the saved workplace unchanged. Updates to an unrelated setting succeed without a new location source when the coordinates and limits remain the same. A relocation leaves the original attempts, events and session snapshot unchanged.

Older workplace writes without `locationSource` fail safely with machine-readable `400 INVALID_INPUT` when creating a workplace or changing coordinates or limits. The API never infers a source. An ordinary settings-only edit remains valid. The existing valid attendance-attempt body remains accepted. Coordinate the additive database migrations with a backend/frontend release window; old clients should be gated from owner workplace writes until they send explicit confirmation evidence. See the [API contract](api-contract.md#workplace-and-scheduling) and [frontend integration guide](frontend-integration.md#selecting-a-workplace-or-attendance-location).

The backend independently checks the unmodified device capture timestamp against PostgreSQL's receipt time: at most 120 seconds old and 30 seconds ahead. A synthetic 110-second path covering GPS acquisition, QR decoding, slow-device work, network transit and request processing passed; a 120.001-second reading and future readings outside the 30-second allowance failed. Accepted attendance events retain the authoritative database time while the attempt retains the original device timestamp. The frontend should reject a fix already stale at acquisition and must not replace the capture timestamp to hide later delay. No geofence or freshness threshold was relaxed.

The timing unit test initially used a malformed helper timestamp and expected a 175-second-old fix to pass. The test fixture was corrected to model a valid 110-second delay and an expired 120.001-second reading; production freshness policy was not changed.

### Release verification

- `pnpm lint` — passed.
- `pnpm typecheck` — passed.
- `pnpm test` — 8 suites / 45 tests passed, including the logger-redaction regression.
- `pnpm contract:check` — 1 suite / 6 checks passed; all 68 operations are documented. `pnpm openapi` regenerated `docs/openapi.v1.json` and `src/generated/api-types.ts` from the reviewed Nest source before the final contract check.
- `pnpm test:integration` — 11 suites / 16 tests passed in 69.976 seconds against the isolated PostgreSQL 16/PostGIS and Mailpit services. The workplace suite covers machine-readable legacy-client errors, failed-confirmation preservation and both map/device legacy reconfirmation.
- Fresh database migration test — all 10 migrations applied on an empty isolated PostgreSQL 16/PostGIS test database; `prisma migrate status` reported current.
- Existing database upgrade test — original eight migrations, seeded data and both new migrations completed. The canonical before/after data snapshot SHA-256 matched exactly (`311037ea8e525812532c7c4e94cfcdbb1580b5013861a3b6cfcf3b3c29af4564`).
- Runtime permission and tenant checks — restricted function execution, forced RLS, unscoped isolation, confirmation foreign keys and coordinate-only attendance update privilege passed. The HTTP suite also covered tenant isolation, attendance idempotency/concurrency, retention, relocation history and owner-only modification.
- Production API image — `docker build -f backend/infrastructure/docker/api.Dockerfile` passed from the repository root, tagged `nthawi-api:phase35c1-reviewed-c99fa0e8`.
- Final frontend contract reference: [`openapi.v1.json`](openapi.v1.json), SHA-256 `09a65bd59fffd8312fdfa5bce68c936c1e0ff0226b36b9e2a028f291975b7d9e`.

The structured-log probe confirmed a credential-redaction defect; the logger rules and regression test now cover it. No defect in either SQL migration was confirmed, so no follow-on migration was needed. The original eight migrations were not modified. The reviewed production API image was built locally; nothing was pushed, merged, tagged in Git, deployed or applied to production infrastructure.

## 36 — Authoritative data, dedicated administration and attendance credentials

### Root causes found

- `Register.rows()` applied `workplaceScope()` to employee-owned history. That scope resolves the employee's *current* assignment, so a historical shift at a previous workplace disappeared from personal history while the employer report still showed it. Supervisors were also scoped twice, and the `employeeId` filter was silently ignored for employees.
- `summary()` summed `grossDurationSeconds ?? 0`, turning an `OPEN`/`INCOMPLETE` session with no checkout into a measured zero. `records.ts` derived an unfinished row's `attendanceStatus` from wall-clock time at read time rather than from a persisted session outcome, and `grossDurationSeconds` did not distinguish null from zero.
- Rejected-attempt lists used `new Date('YYYY-MM-DD')` (UTC midnight) for `from`/`to`, while planned shifts were generated in the organisation timezone. An `Africa/Blantyre` day start is two hours before UTC midnight, so local-early rejected attempts were missing from lists and exports for the same date.
- The direct CSV export and the stored object-storage export used different column names, so "the same report" produced two different schemas.
- Organisation setup returned a fixed country and a fixed organisation-wide GPS accuracy field that were not stored. They looked like configured records.
- Ordinary `POST /auth/login` accepted an `otp` and created a session whose `platformAdmin` flag could be true. Admin routes guarded only on a flag carried in the request user, so an ordinary login could establish a privileged session. The database directory checked `mfa_verified` but not session audience.
- WebAuthn was absent. QR/PIN/GPS established workplace-related evidence but could not identify the person presenting a shared password.
- The HTTP error envelope omitted a request ID for application errors, and only generic timeouts were documented.

### Implemented

- All register, report, dashboard and export reads use one `reportPeriod()` helper. Bounds are computed in the organisation timezone from `YYYY-MM-DD` and compare against a shift's actual `scheduledStartAt`. `reportDate` is the organisation-local start date. Personal history is filtered only by the authenticated employee's membership; employer reads honour role and workplace scope once. Employee and employer reads of the same date now return identical rows.
- Durations are derived from actual `checkInAt`/`checkOutAt` instants only for `COMPLETED` sessions. Open/incomplete rows report `null`; a genuinely measured zero remains `0`. Dashboard totals sum only measured values and return `null` when none exist. Both CSV writers share `attendanceCsv()`.
- `attendance/me/today` now returns the authenticated employee's real `records`, current `openSession` and local `date`. `employmentStartDate`/`employmentEndDate` are date-only strings. Unknown settings are `null`, not filled with demonstration values. No endpoint returns fixture data.
- Sessions now have an `audience` (`ordinary` or `platform`). Ordinary login always sets `platformAdmin: false`, regardless of an `otp` field. `POST /platform/auth/login` requires password plus a current unused TOTP and sets a separate `ws_admin_session` cookie scoped to `/api/v1/platform`. Platform controllers require both that platform-audience session and the exact `ADMIN_ORIGIN`; ordinary cookies and headers cannot be substituted. `ws_admin_directory()` was replaced to require `audience='platform'`. Successful and denied administrative login/logout and provisioning are written to `platform_auth_audit`. Existing MFA sessions were revoked by the migration to force a controlled re-enrolment.
- New additive migration `202612040001_attendance_security` adds org policy (`optional`, `required`, `required_non_backup`), pending/approved/rejected/revoked personal credentials, single-use attendance challenges and an administrative audit table. All new tables use FORCE RLS with the existing tenant policy; the runtime role has no key-material or audit-read grant.
- Enrolment requires a login within five minutes, a server-issued challenge, WebAuthn attestation verification (signature/counter/origin/RP/UV), and employer approval. A replacement follows the same flow and revokes the predecessor atomically when approved. `required_non_backup` rejects backup-eligible credentials.
- Every enforced check-in/check-out obtains a challenge bound to organisation, employee, session, action and `clientRequestId`, verifies signature, challenge, origin, RP ID, UV flag, ownership, membership, approval, expiry and single-use consumption inside the attendance transaction, and records the credential on the attempt. QR/PIN, assignment, GPS freshness/accuracy, geofence, scheduling and event ordering remain unchanged. Interrupted retries with the original ID and byte-identical fingerprint return the persisted receipt after the challenge is consumed; conflicting reuse returns 409.
- Lost/unsupported devices use employer-reviewed replacement credentials or `credential_exception` corrections with a mandatory review note. Enrolment, approval, rejection, replacement revocation and review write audit records. Owner-only seven-day indicators count repeated replacements, failed verifications, revoked-key presentations, workplace denials and implausible location transitions; they are review signals, not determinations.
- Errors now carry `requestId`, safe messages and machine codes for expiry, timeouts, verification failure and credential states; stack traces and database details remain server-side.

### Verification evidence

- Isolated `.*_test` PostgreSQL 16/PostGIS 3.5 with disposable Docker Compose project `nthawi-refine36-local`, ports 56836 (DB) and 51336/58336 (Mailpit). No production database, DNS or deployment was touched.
- Existing-DB upgrade: 10 prior migrations applied, synthetic fixture written, snapshot hashes of `attendance_sessions` (`0c13872b8d67f9b1eed3ed858e3cd64b`), `employees` (`88a5784bebe1d4d05532859dee7427d6`) and `audit_logs` (`0e595c715aec82a39a9177de9377f1e5`) unchanged after `202612040001_attendance_security`. Fresh installation: all 11 migrations applied on an empty isolated database.
- `pnpm --dir backend lint`, `typecheck`, `build` and `openapi` passed. Final unit suite: 8 suites / 50 tests passed, including the 6 contract checks (79 operations). Final integration suite: 13 suites / 18 tests passed against an isolated `*_test` database, including the new employee-data consistency suite and the WebAuthn security regression suite. The latter covers enrollment, approval, shared-password denial, challenge replay/expiry/action binding, idempotent receipt recovery, revocation, recovery, tenant isolation and employee/employer record and summary agreement.
- API and backup production images built locally. Final local p50/p95 (8 samples): login 224.46/415.82 ms, `/auth/me` 29.88/52.96 ms, attendance context 109.63/155.42 ms, dashboard 82.14/266.57 ms, report 71.70/112.91 ms, CSV 48.23/84.85 ms. Attendance context now includes one extra scoped history query; fixture rows are minimal, so no speculative indexes were added. Timings vary with host load and are not a production capacity claim.

### Limitations

- WebAuthn raises the cost of credential sharing but does not prove that the original enrolled person is physically present. A determined colleague with the enrolled authenticator can still impersonate them; backup-eligible passkeys can move between devices.
- The backend cannot validate browser/WebAuthn client behaviour or actual authenticator secure-context handling; real-device and browser compatibility testing remains a frontend/device task.
- Rotating workplace QR codes were evaluated but not implemented: they would shorten a copied code's lifetime without proving identity. Static QR/PIN compatibility is preserved.
- Kiosk Mode is not implemented. `ADMIN_ORIGIN` must remain empty until the dedicated admin frontend is deployed; no DNS or Caddy admin host was activated.

## Phase 37 — supervised attendance device registration

**Release candidate:** `release/phase37-backend`, based on `v0.2.0-rc.1`. See the [endpoint inventory, error codes and rollout rules](api-contract.md#personal-attendance-credentials) and [browser ceremony instructions](frontend-integration.md#personal-attendance-credentials).

Phase 36 already provided cryptographic verification, independent owner approval, atomic key replacement, a partial unique index for approved keys, QR/PIN and PostGIS checks, replay protection, receipt recovery and reviewed corrections. Employees could initiate enrolment without supervision; challenge issuance did not establish the intended workplace or bind the captured GPS payload. New organisations defaulted to optional verification, and credential rows lacked approval and revocation provenance.

Phase 37 requires an employer identity confirmation, single-use registration code and recent login before enrolment. Clock challenges bind all material attendance inputs. Owners can explicitly delegate credential review to workplace-scoped supervisors. Replacement requires a request, a new supervised ceremony and independent approval. Audit events and owner notifications support investigation. The existing correction, reporting, CSV and original-event paths remain in use.

**Migrations:** `202612040002_supervised_registration` adds RLS-protected hashed registrations with tenant-composite foreign keys, employer delegation, a replacement request timestamp, credential lifecycle metadata and challenge binding. Only the default for new organisations changes. `202612040003_credential_access_audit` adds a session-checked, insert-only database function so denied access can be recorded in the target tenant without exposing its records. The 11 earlier migrations and the approved-key index are retained.

**Contract:** 84 operations. SHA-256 for `docs/openapi.v1.json`: `ad6ea1258ddcacbc313e9a2179fc5750e36fd926a1505b609fa4a105b08c49d7`; for `src/generated/api-types.ts`: `8720b3a99972b5f02e6c765c0ace224338bf53718bf0fb4de2e8228da7e0966e`.

**Physical-device acceptance still required:** use the staging HTTPS origin with the matching frontend. On iOS/Safari and Android/Chrome, run supervised enrolment, approval, QR check-in, PIN check-out, cancellation of the local verification prompt and receipt recovery after a dropped response. Try the employee password on a second device without the credential. Test a synchronised passkey in both policies and a non-backup authenticator in strict mode; replace it and verify the prior key fails. Check reported GPS accuracy inside and near the actual workplace boundary.

Verification is local to the authenticator and may use its unlock PIN. The API receives no biometric sample or private key. WebAuthn with `attestation: none` does not establish a hardware identity or prove who holds the phone. An approved synchronisable key may work on another device; strict mode relies on the verified non-backup flag, not proof of physical phone ownership. A sole owner who is also an employee needs an independent authorised reviewer.

### Automated verification performed

- `pnpm --dir backend lint`, `typecheck`, `build`, `test` (9 suites / 51 tests), `contract:check` (6 checks / 84 operations) and `test:integration` (14 suites / 21 tests) passed against an isolated `nthawi37_test` PostGIS database with locally issued credentials.
- All 13 migrations were applied in order. `backend/test/phase37-upgrade.sh` replayed the 11 Phase 36 migrations, inserted a representative `optional` tenant and approved backup-eligible credential, then verified that policy, key material and status are unchanged while a new organisation gets `required` and cannot read another workspace.
- Production API and backup images built; the API container passed liveness, readiness, plans, unauthenticated access, origin, admin-origin, MFA and Swagger smoke checks. Restic repository check passed and the local backup/recovery drill fingerprint comparison passed after correcting the host-side health probe to use TCP. ShellCheck passed for all tracked shell scripts plus the new upgrade test.
- No production data, DNS, Hostinger staging or `v0.2.0-rc.1` was modified. This backend is prepared, not published as `v0.2.0-rc.2` and not deployed.

## Phase 38 — public attendance device references and onboarding readiness

**Release candidate:** `release/phase38-backend`, based on the verified `v0.2.0` production commit `c90d7ad7259fcdf27726cb803f3a832a5beba684`. See the [endpoint inventory and error codes](api-contract.md#personal-attendance-credentials) and the [frontend onboarding and readiness contract](frontend-integration.md#personal-attendance-credentials).

Each credential now has an immutable, globally unique public `attendanceDeviceId` (`NTW-` plus an uppercase UUIDv4, 128 random bits). The additive migration backfills every existing credential and installs an update trigger; tenant isolation, RLS, WebAuthn keys, approval provenance, policies, attendance records, corrections and the approved-key index are unchanged. An `optional` organisation still accepts QR/PIN attendance without a device.

An employer can issue a supervised code for an invited or active employee, before or after activation, and can explicitly initiate replacement after identity verification. The old approved credential remains usable until independent approval atomically revokes it. Employee profiles and attendance context expose backend-derived `attendanceRegistrationState`, `attendanceReady` and the currently approved public reference. Deferred, cancelled or expired setup never deletes the employee. The reference, a password or a copied WebAuthn ID cannot authorise attendance; the employee still performs WebAuthn on the intended device with a fresh login, exact origin/RP ID, UV, tenant/employee binding, QR/PIN, GPS, schedule, replay and idempotent receipt checks.

**Contract:** 84 operations. SHA-256 for `docs/openapi.v1.json`: `bed87800f0f96ec2e09aaf05da8bc5ca199ba3e08ce2701ccb360503219a3a77`; for `src/generated/api-types.ts`: `f8a6ef2d37080432348c1c4e1c3496e1faecc0b1b6f261c7956ed2c102408503`.

### Automated verification performed

- `pnpm --dir backend lint`, `typecheck`, `build`, `test` (9 suites / 51 tests), `contract:check` (6 checks / 84 operations) and `test:integration` (14 suites / 23 tests) passed against an isolated PostGIS test database. The targeted onboarding, QR check-in, PIN check-out, copied-ID and replacement integration suites also passed on the final source (2 suites / 6 tests).
- All 14 migrations applied in order. `backend/test/phase37-upgrade.sh` replayed the 11 Phase 36 migrations and a v0.2.0 approved credential, backfilled it with a unique Device ID, preserved policies, keys, attendance events, sessions, attempts and a correction, proved the ID is immutable and unique, and performed a signed checkout plus PIN check-out with the original key. A new tenant still starts at `required` in its own workspace.
- Production/backup dependency and full-tree audits reported no known vulnerabilities after patching transitive development dependencies. Production and backup Docker images built; the API container passed the Phase 37 runtime smoke checks before the final source edit. ShellCheck passed for all tracked shell scripts.
- A disposable Restic backup/restore drill compared 35 public tables, 14 migrations, PostGIS, privileges and RLS policies; the fingerprints matched exactly.
- A rebuilt production image smoke check and physical-device acceptance on iOS/Safari and Android/Chrome remain required. WebAuthn does not prove handset ownership and cannot enumerate other credentials installed on a phone. No production data, tags, image, DNS or deployment was changed by this work.
