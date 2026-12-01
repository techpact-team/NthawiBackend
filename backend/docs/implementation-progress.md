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
