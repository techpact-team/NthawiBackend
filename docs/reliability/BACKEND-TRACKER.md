# Backend engineering tracker: Phase 43 reliability

Branch: `release/phase43-backend-reliability`, based on `ca43296` (PR #4: the
Windows Argon2 / cross-spawn 7.1.2 repair and the clock-independent analytics
fixture), which is based on `main` at `a3d5877`.

Statuses: NOT STARTED · IN PROGRESS · IMPLEMENTED · VERIFIED · FAILED · BLOCKED · NOT APPLICABLE.

**How results were verified.**

- **Local:** Windows 11, Node 22.23.5, pnpm 10.28.2, Docker 29.10.1, against an
  isolated PostGIS 16-3.5 container and Mailpit (Compose project
  `nthawi-test`, database `nthawi_test`).
- **CI:** GitHub Actions on Linux and Windows. Links are in
  [BACKEND-RELEASE-READINESS.md](BACKEND-RELEASE-READINESS.md).

Documentation was consolidated:

| Requested file | Consolidated into |
|---|---|
| `WORKFORCE-RELIABILITY.md`, `ATTENDANCE-INVARIANTS.md` | [WORKFORCE-AND-ATTENDANCE-INVARIANTS.md](WORKFORCE-AND-ATTENDANCE-INVARIANTS.md) |
| `BACKEND-ARCHITECTURE.md`, `DATABASE-MIGRATION-REPORT.md`, `BACKEND-TEST-RESULTS.md`, `BACKEND-SECURITY-REVIEW.md` | [BACKEND-RELEASE-READINESS.md](BACKEND-RELEASE-READINESS.md) |

| ID | Priority | Status | Observed defect / scope | Root cause | Implementation and files | Tests and actual results | Commit |
|---|---|---|---|---|---|---|---|
| BE-00 | P0 | VERIFIED | Preserve existing work and integrate Phase 43 | Phase 43 existed in three places: the bundle `backend.patch`; the uncommitted `NthawiBackend-phase43` tree (same patch on `a3d5877`); and an unpushed candidate commit `7624f5a` in `Nthawi-phase45-candidate-…` (same patch on `ca43296`, which recorded "pnpm test failed"). The three were byte-identical apart from the untracked migration. | Classification: patch **applicable**, applied once, by cherry-picking `7624f5a` as `22c4946`. The `Apply`, `Sync`, `Fix-NthawiWindowsInstall` and `Finish` scripts were **not executed**. `Apply` targets `a3d5877`, and the Windows fix is already in `ca43296`. No repository, branch or uncommitted work was modified or deleted. | The recorded "pnpm test failed" did not reproduce: 51/51 unit tests passed after `prisma generate`. | `22c4946` |
| BE-01 | P0 | VERIFIED | Dependency and build reliability | cross-spawn 7.1.1 regression (fixed in `2a8f3a0`, preserved) | No changes | Local: frozen install; `cross-spawn` resolves to 7.1.2 everywhere; Argon2 `argon2id m=65536,t=3,p=4` hashes, verifies, and rejects a wrong password; generate, typecheck, lint and build pass. CI: Windows install workflow and Linux pipeline pass. The historical v0.2.1 worktree cannot install on Windows (its lockfile predates the repair); that step runs on Linux CI and passed. | n/a |
| BE-02 | P0 | VERIFIED | "Refresh the page to see the latest information" on employee creation | Four distinct failures (Micro allowance, duplicate email, double submit, duplicate client code) all returned a bare 409 `CONFLICT`. The production screenshot matches the allowance case. Reproduced on pre-patch code. | Phase 43 codes plus: context-aware classification of unique-index races (Prisma reports `target: null`); `EMPLOYEE_NOT_INVITABLE`; internal columns omitted at query level. Files: `employees.service.ts`, `invitations.service.ts`, `api-error.ts` | New `employee-lifecycle.integration.spec.ts`: 7/7, asserting committed state. A mutation check confirmed the edit-race test fails without the fix. | `e990ea3` |
| BE-03 | P0 | VERIFIED | Attendance reliability | A reused attempt `clientRequestId` with a different payload returned a bare `CONFLICT` | `ATTENDANCE_REQUEST_CONFLICT`. File: `attendance.service.ts` | New `offline-sync` spec: concurrent duplicates, receipt recovery, employee scoping, stale capture, exactly-once check-out, PIN limit. Existing `phase41`, `workforce`, `attendance-security` and `device-registration` suites pass. Known limitations are in the invariants doc §4. | `e990ea3`, `b596f3e`, `69eb5bd` |
| BE-04 | P0 | VERIFIED | Offline synchronisation support | Deferred verified attendance is not securely possible (120 s freshness, single-use WebAuthn, current QR/PIN) | **Model B**: the existing corrections API already provides idempotency. `CorrectionResponse.clientRequestId` is now declared, and the internal fingerprint is no longer returned. | `offline-sync` spec: duplicate, concurrent and late deliveries; every permanent rejection class; tenant, employee and eligibility refusals; approval as the only path to attendance | `b596f3e`, `69eb5bd` |
| BE-05 | P1 | VERIFIED (existing + targeted) | Authentication and authorisation | No defect found | No changes. Role-action matrix in the readiness report. | Existing `identity`, `tenants`, `foundation`, `phase40-*` and `phase41` suites pass. New: supervisor 403 on every employee write with no state change; cross-tenant 403; shared-link identity takeover refused. | n/a |
| BE-06 | P1 | VERIFIED | Migration integrity | n/a | Phase 43 migration (additive). `phase37-upgrade.sh` extended to seed a removed employee before Phase 43 and verify preservation, the unique index and the CHECK constraint. | Fresh install (local and CI); historical upgrade including the Phase 43 checks (local without the legacy step; CI complete) | `d69d34d` |
| BE-07 | P2 | VERIFIED (review) | Operational reliability | No defect found | No changes. Conflict logging (`api.conflict`) records only the request ID and code. | Existing `job-runner`, `notifications`, `phase40-mail`, `operations` and `retention` suites pass | n/a |
| BE-08 | P0 | VERIFIED | API contract | The Phase 43 snapshot was hand-edited. Three runtime fields were undeclared. | Regenerated with the repository generator (output identical to the Phase 43 hand edit plus the new codes). Strict response validation added. | `contract:check` 6/6; strict validation on the three touched endpoints | `e990ea3`, `69eb5bd` |
| BE-09 | P1 | VERIFIED (local) | Security and performance | No defect found | No changes. Measurements are in the readiness report. | `pnpm audit --prod` and `pnpm audit`: no known vulnerabilities | n/a |
| BE-10 | P0 | VERIFIED | Full test execution | Rate-limit exhaustion when new suites call invitation acceptance (25 per IP per 15 min) | The offline fixture links memberships directly | Local final run: lint 0 problems; typecheck OK; unit 51/51; contract 6/6; integration 19 suites, 51 tests passed; build OK; Docker image builds | `b596f3e` |
| BE-11 | P0 | VERIFIED | CI/CD | n/a | No workflow changes. Images publish only on push to `main` or `v*` tags; deployment runs only from the frontend repository on `main`. | Linux and Windows pass on `d69d34d` and on `69eb5bd` (the last code commit). The documentation commit's runs are on the PR. | n/a |
| BE-12 | P0 | VERIFIED | Free pilot: employees cannot be registered past the plan limit (Micro: 3) | `allowance()` always applied the plan's `employeeLimit` | `EMPLOYEE_LIMIT_ENFORCED` (unset, empty or `false` = pilot, limit suspended; `true` = enforced; other values stop startup). `allowance()` skips the employee count while suspended but keeps the row lock. Additive required `SubscriptionResponse.employeeLimitEnforced`. Files: `environment.ts`, `workforcescope.ts`, `operations.module.ts`, `api-contract.dto.ts`, OpenAPI and generated types, Compose files, `deployment.md` | Local: lint and typecheck OK; unit 9 suites, 56 tests; contract 6/6; integration 19 suites, 52 tests (new pilot test; the three quota tests now pin enforcement). Production image run black-box in production mode: pilot creates employees 4 and 5 on Micro and reactivates past the limit; `true` refuses the 4th with `EMPLOYEE_LIMIT_REACHED`; an invalid value stops startup. CI: PR #6 and main run 49007441417 pass; image published ([readiness §7](BACKEND-RELEASE-READINESS.md#7-ci-verification)) | `a72a67a`, `1e73f1c`; merged as `aabb12c` |

## Open items

- **Strict validation for all endpoints.** Extend strict response validation
  (undeclared fields are errors) beyond the three touched endpoints, and fix
  any further undeclared fields found. Out of scope for this release.
- **Midnight reassignment edge case.** A late check-in after midnight, for an
  overnight shift on the last day before a workplace reassignment, is refused
  (invariants doc §4.1).
- **Frontend.** Add copy for `EMPLOYEE_NOT_INVITABLE` and
  `ATTENDANCE_REQUEST_CONFLICT`, send `clientRequestId` on employee creation,
  and re-pin to the published commit
  ([API-CONTRACT-HANDOFF.md](API-CONTRACT-HANDOFF.md)).
- **Release decisions.** Phase 43 (PR #5, `9b9ea18`) and the free pilot change
  (PR #6, `aabb12c`) were merged with authorisation and their images published
  by CI. The production migration and deployment still need explicit
  authorisation; neither was performed.
- **Ending the pilot.** Enforcement resumes only after an operator updates the
  server's Compose copy and sets `EMPLOYEE_LIMIT_ENFORCED=true`
  ([deployment.md](../../backend/docs/deployment.md#free-pilot-employee-limits)).
