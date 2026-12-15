# Backend release readiness: Phase 43

This report consolidates the requested architecture summary, database migration
report, test results and security review. Task-level status is in
[BACKEND-TRACKER.md](BACKEND-TRACKER.md).

## 1. Decision

**Backend candidate: ready for review and merge, subject to the conditions
below. Not deployed.**

> **Update, 2026-12-12.** Phase 43 was merged as `9b9ea18` and the free pilot
> employee-limit change as `aabb12c`. CI verified and published both images
> (§7). Condition 1 is met. Conditions 2 and 3 still apply, and nothing has
> been deployed. For `aabb12c`, the frontend must also sync
> `SubscriptionResponse.employeeLimitEnforced`.

- All backend gates that can be verified without production access pass,
  locally and in CI.
- Merging, publishing the image, running the production migration and
  deploying each need explicit authorisation. None were performed.

Conditions before production:

1. **Review and merge the PR.** The image is published by the existing workflow
   only on push to `main`; no digest exists yet.
2. **Frontend first.** Update the frontend for the 11 classified codes (2 beyond
   the Phase 43 frontend patch) and re-pin it to the published commit
   ([API-CONTRACT-HANDOFF.md](API-CONTRACT-HANDOFF.md)). Until then, the
   frontend typecheck fails on the synchronised contract.
3. **Back up before migrating.** Take and verify a backup immediately before
   running the migration. `release.sh` checks the backup configuration but
   does not take a backup before `migrate`.

## 2. Completion gates

| Gate | Result |
|---|---|
| B0 Existing source and Phase 43 preserved | Pass: patch applied once; no repositories, branches or uncommitted work were changed |
| B1 Clean Windows and Linux installs | Pass: local Windows; CI Windows and Linux |
| B2 Employee creation defect resolved | Pass: root cause reproduced and every failure classified (invariants doc §1) |
| B3 Employee concurrency and lifecycle | Pass: `employee-lifecycle` 7/7; `phase41` |
| B4 Attendance correctness | Pass: existing suites plus `offline-sync` |
| B5 Offline synchronisation API | Pass: Model B verified ([OFFLINE-API-HANDOFF.md](OFFLINE-API-HANDOFF.md)) |
| B6 Authentication and tenant isolation | Pass: existing suites plus new cross-tenant, role and identity tests |
| B7 Database migrations | Pass: fresh install and historical upgrade with Phase 43 checks |
| B8 API contract | Pass: generated, checked, strict-validated on the touched endpoints |
| B9 Unit and integration suites | Pass: 51/51 unit, 6/6 contract, 19 suites / 51 integration tests |
| B10 Security audits | Pass: `pnpm audit --prod` and `pnpm audit`, no known vulnerabilities |
| B11 Docker and backup verification | Pass in CI (image build, backup image, backup/restore, production container smoke test); local image build passes |
| B12 Windows and Linux CI | Pass (links in §7) |
| B13 Frontend handoff | Complete (backend side); the frontend changes are not made here |

## 3. Architecture summary

The backend is a NestJS 11 modular monolith (`backend/src/modules`):

- `auth`, `organisations`, `workforce` (employees, invitations, workplaces),
  `schedules`, `attendance`, `corrections`, `reports`, `operations`
  (billing, notifications, jobs), `storage`, `health`.
- PostgreSQL 16 with PostGIS 3.5, accessed through Prisma 6.19.3. Passwords use
  Argon2 0.44.0.

**Tenant isolation.**

- Every organisation request runs in `Tenants.run`: one interactive
  transaction that sets `app.user_id` and `app.organisation_id`.
- The database enforces `FORCE ROW LEVEL SECURITY` for the runtime role
  `nthawi_app`.
- Inside the transaction, the active membership, organisation and user are
  re-read under lock, and the role is resolved there.
- Employee creation takes `FOR NO KEY UPDATE` on the organisation row; every
  other request takes `FOR SHARE`.

**Errors.**

- Every error is `{ success:false, error:{ code, message }, message, requestId }`.
- Business errors come from `ApiError`; Prisma errors map to safe HTTP classes.
- No database text reaches clients. The integration tests assert this.
- `X-Request-Id` is set on every response.

**Idempotency.** Each write path has a client key, an HMAC or SHA-256 request
fingerprint, and a database unique index:

- employee creation (`clientRequestId`, new in Phase 43);
- attendance attempts (`clientRequestId`, required);
- corrections (`clientRequestId` or the `Idempotency-Key` header).

**Asynchronous work.** Outbound email uses the `auth_mail` queue (Mailpit
locally); notifications use the `outbox_events` table and the job runner. Both
are transactional with the write that creates them.

## 4. Database migration report

**Migration:** `202612100001_phase43_employee_reliability`. It is the only new
migration.

| Aspect | Detail |
|---|---|
| Reason | Durable idempotency for employee creation, so a retried "Add employee" never creates a second employee or consumes a second plan slot. |
| Schema changes | `employees.create_request_id UUID NULL`; `employees.create_request_fingerprint TEXT NULL`; unique index `employees_creation_request_key (organisation_id, create_request_id)`; `CHECK employees_creation_request_check`, which requires both columns to be null, or an ID with a fingerprint (non-removed) or an ID without one (removed). |
| Existing data | None changed. Existing rows have nulls, which satisfy the CHECK, and nulls never conflict in the unique index. |
| Locking | Runs in one transaction. `ADD COLUMN` (nullable, no default) is catalogue-only. The index build takes a SHARE lock (writes wait), and the CHECK validation scans `employees` under ACCESS EXCLUSIVE until COMMIT. Duration is proportional to the employee row count: sub-second for current tenant sizes. Run it at low traffic. |
| Compatibility | Additive. The previous application (`ca43296`) was run against the migrated schema in this work and created employees successfully (verification probe), so rolling back the application does not require rolling back the schema. |
| Verification | Fresh database: all migrations apply (local and CI). Historical upgrade: `backend/test/phase37-upgrade.sh` seeds Phase 36 and Phase 41-shape data (including a removed employee), applies every migration, and verifies preservation, a duplicate-request refusal (unique index) and a fingerprint-less refusal (CHECK). It passed locally, without the legacy v0.2.1 client step (which cannot install on Windows), and completely in CI. |
| Recovery | Do not reverse automatically: `release.sh` forbids `migrate reset` and `db push`. Preferred: keep the columns and roll the application back. Manual reversal, only if required and after a backup: `ALTER TABLE employees DROP CONSTRAINT employees_creation_request_check; DROP INDEX employees_creation_request_key; ALTER TABLE employees DROP COLUMN create_request_fingerprint, DROP COLUMN create_request_id;` then delete its row from `_prisma_migrations`. |

## 5. Test results

**Local** (Windows 11; isolated `nthawi_test` database; final code commit
`69eb5bd`):

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | Pass (cross-spawn 7.1.2; Argon2 built) |
| `pnpm --filter @nthawi/api generate` | Pass (runs in postinstall and again in the build) |
| `pnpm lint` | 0 problems |
| `pnpm typecheck` | Pass |
| `pnpm test` | 9 suites, 51 tests passed |
| `pnpm --filter @nthawi/api contract:check` | 6 tests passed |
| `pnpm --filter @nthawi/api test:integration` | 19 suites, 51 tests passed |
| `pnpm build` | Pass |
| `pnpm audit --prod --audit-level low` / `pnpm audit --audit-level low` | No known vulnerabilities |
| `docker build -f backend/infrastructure/docker/api.Dockerfile .` | Pass |
| `phase37-upgrade.sh` (legacy step skipped on Windows) | Pass, including the Phase 43 checks |

**Two things to know before re-running locally.**

- **Rate-limit counters persist.** They live in the database (for example,
  25 invitation acceptances per IP per 15 minutes). Running the integration
  suite repeatedly against the same test database within 15 minutes can fail
  with 429. CI always uses a fresh database. Locally, clear
  `rate_limit_counters` in the **test** database between runs.
- **Change to an existing assertion.** `attendance-security.integration.spec.ts`
  previously expected the generic `CONFLICT` for attendance request-ID reuse.
  It now expects `ATTENDANCE_REQUEST_CONFLICT`. This is an intentional
  classification change (still HTTP 409), not a weakened expectation.

**Local latency samples** (8 samples per operation; local Docker on Windows,
so indicative only):

| Operation | p50 ms | p95 ms |
|---|---|---|
| Login (Argon2) | 147 | 211 |
| Session check (`auth/me`) | 32 | 41 |
| Attendance context | 102 | 140 |
| Attendance attempt | 40 | 120 |
| Dashboard summary | 55 | 80 |
| Attendance report | 53 | 111 |
| CSV export | 40 | 48 |
| Employee creation (request log, n=45, includes deliberate lock-contention tests) | 120 | 339 |

No query problem was evidenced, so no optimisation was made.

- Employee creation is intentionally serialised per organisation.
- Listing and report ranges are bounded by organisation and date range.

## 6. Security review

| Area | Finding |
|---|---|
| Object-level authorisation and tenancy | Every organisation route uses `Tenants.run` (membership re-checked under lock) and database RLS. New tests: a foreign organisation's workplace or schedule IDs cannot be assigned; cross-tenant reads and writes get 403; one employee cannot read another's receipt. |
| Role checks | Enforced on the server (matrix below). Supervisor writes to employee administration are refused, and the test verifies that no state changes. |
| Identity | Removing an employee never deletes or disables the global user. A shared link cannot claim an existing identity without that identity's password. |
| Input and SQL | `ValidationPipe` (whitelist, forbid non-whitelisted fields); 32 KB JSON limit; raw SQL uses Prisma tagged templates (parameterised). No string-built SQL was added. |
| CSRF and CORS | Writes require an exact `Origin` (`APP_ORIGIN`, or `ADMIN_ORIGIN` for `/platform`) plus `X-Nthawi-Request: 1`. CORS uses credentials with exact origins. |
| Cookies and sessions | `ws_session`: HttpOnly, SameSite=Strict, Secure in production, path `/api/v1`, 12 h lifetime, server-side revocation. The admin session is separate (`/api/v1/platform`, password plus TOTP). |
| Rate limiting | Login (per IP 120, per email 15 per 15 min), registration, recovery, invitation preview and acceptance, admin flows; workplace PIN 8 failures per employee per 15 min (new test). |
| CSV formula injection | `csvCell` prefixes cells that start with `= + - @`, tab or CR/LF; the export contains IDs, statuses and timestamps only. |
| Error leakage | No Prisma or constraint text in responses (asserted). The new `api.conflict` log records only the request ID and error code. |
| Secrets in logs and responses | The PIN is never echoed (asserted). Employee-creation and correction fingerprints are no longer returned. The employee-creation fingerprint is an HMAC under `CREDENTIAL_KEY` and is cleared on removal. |
| Dependencies | `pnpm audit`: no known vulnerabilities. The `cross-spawn` override (7.1.2) is preserved. |
| Location | Browser GPS is spoofable. Device verification and workplace QR/PIN reduce the risk; they do not remove it. Offline times are unverified until reviewed. |

**Role-action matrix**, from code inspection. "Scoped" means the supervisor's
supervised workplaces.

| Action | Owner | Supervisor | Employee | Platform admin |
|---|---|---|---|---|
| Create, edit, (de)activate, remove or invite employees | Yes | No (403) | No (403) | No (separate API) |
| List employees | All | Scoped | Self | — |
| Create or edit workplaces and schedules | Yes | No | No | — |
| Approve or revoke attendance devices | Yes | Scoped, with the `manageAttendanceCredentials` grant | No | — |
| Organisation attendance-security policy, billing, logo | Yes | No | No | — |
| Clock in or out | With an active employee profile | With an active employee profile | Yes | — |
| Submit a correction | With an active employee profile | With an active employee profile | Yes | — |
| Review corrections | All (not their own) | Scoped (not their own) | No | — |
| Attendance records, dashboard, reports | All | Scoped | Self | — |
| Platform administration | — | — | — | `ws_admin_session` with TOTP on `/api/v1/platform` |

## 7. CI verification

| Commit | Workflow | Run | Result |
|---|---|---|---|
| `d69d34d` | Verify Nthawi API (Linux: infrastructure, ShellCheck, Compose, migrations, historical upgrade, lint, typecheck, unit, contract, integration, audits, build, Docker, backup/restore, smoke) | https://github.com/techpact-team/NthawiBackend/actions/runs/48891334576 | success |
| `d69d34d` | Verify Windows dependency installation | https://github.com/techpact-team/NthawiBackend/actions/runs/48891334664 | success |
| `69eb5bd` | Verify Nthawi API | https://github.com/techpact-team/NthawiBackend/actions/runs/48893580990 | success |
| `69eb5bd` | Verify Windows dependency installation | https://github.com/techpact-team/NthawiBackend/actions/runs/48893580893 | success |

Feature-branch runs do not publish images; publication happens only on push
to `main` or `v*` tags, so no image digest existed for the candidate before
merge.

### Published releases

The digests come from each run's `backend-release` artifact and match the
`docker push` line in the publish job log.

| Release | Main commit | Verify and publish run | Image |
|---|---|---|---|
| Phase 43 (PR #5) | `9b9ea18bb180296920d77fb6f411dd6dd40341e8` | https://github.com/techpact-team/NthawiBackend/actions/runs/48950585068 | `ghcr.io/techpact-team/nthawibackend-api@sha256:f932b149f483fef802e15323c58b1fd12aa4ef73fa5cdfe161674bb28200f38d` |
| Free pilot employee limit (PR #6) | `aabb12c18f5c2822cf93397b8b26bc0fe020194c` | https://github.com/techpact-team/NthawiBackend/actions/runs/49007441417 | `ghcr.io/techpact-team/nthawibackend-api@sha256:83caae9cec9e81642fa4be06f78d7abc3d2a82b276adcc5a03088bac2b88a960` |

The Windows dependency installation workflow also passed on both commits
(runs 48950585034 and 49007441411). A later documentation-only merge publishes
a new image built from the same code, but the frontend should pin the release
above that carries the contract it was tested against.

## 8. Local startup

From the repository root (PowerShell):

```powershell
Copy-Item backend\.env.example backend\.env   # then replace every placeholder
pnpm install --frozen-lockfile
docker compose -f backend/compose.yml up -d --wait db mail
pnpm --filter @nthawi/api migrate
pnpm dev                                      # builds, then starts the API (PORT, default 3001)
```

Integration tests need an isolated database whose name ends in `_test`, plus
`ADMIN_ORIGIN` and `MAILPIT_TEST_URL`. Mirror the "Configure isolated testing
environment" step in `.github/workflows/backend.yml`, and use a separate
Compose project name and ports, for example:

```powershell
docker compose -p nthawi-test -f backend/compose.yml up -d --wait db mail
```

Then run `pnpm --filter @nthawi/api test:integration`.
