# Backend implementation plan

This plan records the client interfaces used to design the server from baseline `cae7cbb`. The frontend is now maintained separately; see the [integration contract](api-contract.md) for the current API.

## Interface inventory and contracts

| Existing interface | Required service under `/api/v1` |
|---|---|
| `/`, `/pricing` (`marketing`) | Read public subscription plans; no workforce data. |
| `/sign-in`, `/register`, `/forgot-password`, `/reset-password`, `/activate`, `/invitation` (`account`) | `/auth` registration/login/logout/me, email-token consumption, password recovery, invitation lookup/acceptance, profile. Registration currently expects an immediate owner session; email control must be verified before workforce access. |
| `/workspace/[slug]` shell, switcher, onboarding and settings (`shell`, `workspace-admin`) | Membership discovery, organisation detail/update, persisted setup completeness, trial and settings. Resolve slug only against authorised memberships. |
| Employees, profiles, workplace map/poster, schedules (`workforce`, `workforce-forms`, `workplace-location`) | Scoped employee/workplace/schedule reads and writes, effective assignments, invitation lifecycle, credential creation/rotation and QR reprint. |
| Owner/supervisor dashboard, live register, records, timesheets, reports, exports (`attendance-data`, `trend`) | Query planned shifts and effective sessions; server classifications, explicit denominators, range filters, safe CSV, supervisor workplace predicates. |
| Employee home/clock/history/schedule/profile (`employee`, `clock`, `camera`) | Self context, shift/history reads, explicit check-in/out, idempotent attempt receipt/reconciliation, scoped corrections. |
| Exceptions (`corrections`), notification feed, billing | Audited reviews and adjustments; outbox delivery, subscriptions and manual payment records. |
| Platform dashboard, organisations, subscriptions, settings, support (`platform`) | Separate MFA-protected namespace for metadata, health, plan/trial/payment administration and audited support; no implicit employee-record access. |

## Dependencies and order

1. Separate TS build and Nest bootstrap, validated environment, sanitised HTTP errors and Pino logs, OpenAPI, liveness/readiness, PostGIS migration and restricted runtime login. Verify against an isolated real database.
2. `users`, `sessions`, `auth_tokens`, `platform_admins`, rate counters. Argon2id, opaque revocable sessions, origin/CSRF guard, verified email delivery and secure admin provisioning.
3. `organisations`, `memberships`, `audit_logs`, plans/subscriptions (needed for atomic registration). Transaction-local RLS; separate own-membership discovery from scoped data access. Verify pooled connection reuse.
4. `employees`, `invitations`, `workplaces`, `workplace_credentials`, `employee_workplaces`, `supervisor_workplaces`. Composite FKs, effective intervals and locked allowance checks.
5. `work_schedules`, `schedule_days`, `schedule_assignments`, `planned_shifts`. Generate timezone-aware snapshots and verify overnight eligibility and historical immutability.
6. `attendance_attempts`, `attendance_events`, `attendance_sessions`: employee lock, keyed request fingerprint, PostGIS uncertainty test, server clock, immutable receipt and outbox in the same transaction. Test retries, rollback, concurrent check-ins and missing check-outs.
7. `attendance_corrections`: reviewer scope, locked session/version, immutable adjustment, audit and notification.
8. Integrate each live screen through the existing adapter. Generate expectations from planned shifts, not current roster settings. Keep gross time separate from estimated net time.
9. `notifications`, `outbox_events`, `payment_records`, `stored_files`; SKIP LOCKED processing, retries, expiry, platform metadata and restricted private storage.
10. Caddy, HTTPS, reviewed CI releases, PostgreSQL backups with separate off-site credentials, restore drills and pilot acceptance tests.

## Decisions and verification risks

- The current types expose a retrievable PIN, optional geofencing, unscoped `/me` and frontend-derived lateness. Do not replicate these as security decisions. Show a newly issued PIN once; require location and explicit tenant/workplace context. An offline draft remains a correction.
- Preserve slug-based navigation and existing visual components. Treat the typed adapter as a translation layer; change UI models where their semantics cannot represent a server result.
- Prisma for ordinary reads/writes; migrations own partial/exclusion constraints, RLS and PostGIS SQL. Run application queries under a non-owner, non-BYPASSRLS role. A runtime connection string must never double as migration credentials.
- SMTP, encryption/pepper keys, private storage, DNS/VPS and independent backup account are operator inputs. No deliveries, deployments or backup restores should be inferred from configuration alone.
- Pilot assumes one shift per local work date, Africa/Blantyre by default, MWK minor units, and no commercial lockout of attendance. Phone coordinates are evidence, not proof of physical presence. Device GPS/camera, network interruption, clock synchronisation and restore drills need independent verification.
