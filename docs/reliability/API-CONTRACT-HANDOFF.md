# API contract handoff: Phase 43 backend

The backend is the source of truth for the API contract. The artifacts below
were produced by the repository generator (`pnpm --filter @nthawi/api openapi`:
build, then `scripts/generate-openapi.cjs`, then `scripts/generate-api-types.cjs`).
They were not edited by hand.

## 1. Artifacts

| Item | Value |
|---|---|
| Branch | `release/phase43-backend-reliability` |
| Commit that last changed the contract | `69eb5bd` (full SHA in the release-readiness report). Later commits on the branch change documentation only. |
| OpenAPI | `backend/docs/openapi.v1.json`, 600538 bytes, SHA-256 `8bac6690b314c80d67cfaae1b91f1d20ab3561f4bdd29bc0d81e0b98619f4d14` |
| TypeScript types | `backend/src/generated/api-types.ts`, 205862 bytes, SHA-256 `2cb6eda6cad0296a9875e1d7131adbbab8716f8691774951f1b861c5baa14b95` |

Checksums are of the committed LF files. `.gitattributes` forces LF for both,
so a Windows checkout and `Sync-NthawiContract.ps1` produce the same values.

**Frontend pin.** Synchronise from the commit that is actually published on
`main` after this branch is merged. That is the commit the backend workflow
builds and publishes as `sha-<commit>`. Set the frontend's `BACKEND_REF` to it.
Do not pin this branch's commit.

## 2. Contract changes relative to `main` (`a3d5877`)

### New request field

- `EmployeeInput.clientRequestId` (optional UUID), for
  `POST /organisations/{org}/employees` only. It is ignored on `PUT`.
  - Generate one per "Add employee" form session.
  - Resend the same value when retrying after a network failure. The server
    returns the employee it already created, even if the plan is now full.

### New response field

- `CorrectionResponse.clientRequestId` (required, nullable UUID).

### Response fields removed

These were returned at runtime but never declared in the contract, so typed
clients cannot depend on them:

- `CorrectionResponse.requestFingerprint` (internal hash).
- `EmployeeResponse.removedAt` (always `null` for visible employees).

### New error codes in `ApiErrorDetailResponse.code` (11)

| Code | HTTP | Raised by | Previously |
|---|---|---|---|
| `EMPLOYEE_LIMIT_REACHED` | 409 | Create employee; reactivate employee. Only while `SubscriptionResponse.employeeLimitEnforced` is true (not during the free pilot) | `CONFLICT` |
| `WORKPLACE_LIMIT_REACHED` | 409 | Create workplace, when a plan sets a workplace limit (the seeded plans set none) | `CONFLICT` |
| `EMPLOYEE_EMAIL_EXISTS` | 409 | Create or edit employee | `CONFLICT` |
| `EMPLOYEE_ID_CONFLICT` | 409 | Create employee with an `employeeCode` that is in use or reserved | `CONFLICT` |
| `EMPLOYEE_EMAIL_LOCKED` | 409 | Edit the email of an employee who has accepted | `CONFLICT` |
| `WORKPLACE_UNAVAILABLE` | **409** | Create or edit employee with an unknown, inactive or foreign workplace | **404 `NOT_FOUND`** |
| `SCHEDULE_UNAVAILABLE` | **409** | Create or edit employee with an unknown, inactive or foreign schedule | **404 `NOT_FOUND`** |
| `EMPLOYEE_REQUEST_CONFLICT` | 409 | Create employee: `clientRequestId` reused with a different body, or for a removed employee | n/a |
| `CONCURRENT_UPDATE` | 409 | Any endpoint: transaction write conflict or deadlock (Prisma P2034), or an unexpected creation race. **Safe to retry** with the same body. | `CONFLICT` |
| `EMPLOYEE_NOT_INVITABLE` | 409 | Resend invitation or create activation link for an active, deactivated or removed employee | `CONFLICT` |
| `ATTENDANCE_REQUEST_CONFLICT` | 409 | Attendance attempt `clientRequestId` reused with a different payload or action | `CONFLICT` |

All other codes, statuses, paths and schemas are unchanged. The generic
`CONFLICT` remains for conflicts that are not classified (for example,
reviewing an already-reviewed correction).

## 3. Required frontend changes

1. **Error copy for every new code.** `lib/api/errors.ts` declares
   `satisfies Record<ApiHttpErrorCode, ErrorCopy>`, so the frontend typecheck
   fails until each new code has copy.
   - The Phase 43 frontend patch already covers 9 of the 11 codes.
   - Add the remaining two:
     - `EMPLOYEE_NOT_INVITABLE`, for example: "This employee has already
       activated their account or is not active. Invitations can only be sent
       to invited employees."
     - `ATTENDANCE_REQUEST_CONFLICT`, for example: "This attempt was already
       recorded with different details. Start a new attempt."
2. **Employee form.**
   - Send `clientRequestId` on creation and keep it across retries of the same
     form submission.
   - Show `EMPLOYEE_LIMIT_REACHED` with a link to the subscription or plan page.
     This is the case behind the production "Refresh the page…" report.
   - Free pilot: when `GET /organisations/{org}/subscription` returns
     `employeeLimitEnforced: false`, hide the allowance limit and upgrade
     prompts. Keep handling a 409 `EMPLOYEE_LIMIT_REACHED` as a real error,
     because enforcement can resume without a contract change.
   - Map `WORKPLACE_UNAVAILABLE` and `SCHEDULE_UNAVAILABLE` to the assignment
     fields. Note the status change from 404 to 409.
3. **Generic conflict copy.** Replace the old `CONFLICT` copy ("Refresh the page
   to see the latest information.") with neutral wording. It is no longer
   produced for employee creation.
4. **Offline.** Follow [OFFLINE-API-HANDOFF.md](OFFLINE-API-HANDOFF.md).

## 4. Runtime and contract agreement

- `pnpm --filter @nthawi/api contract:check`: 6 tests passed (every route
  documented, and responses, errors and the write header declared).
- Integration tests validate real responses against the contract with
  `expectOpenApiResponse`.
- **Strict validation** (a new mode that also fails on undeclared fields)
  covers `EmployeeController_create`, `AttendanceController_submit` and
  `CorrectionsController_create`. It found the three undeclared fields listed
  above, which were then fixed.
- Other endpoints are validated in the existing non-strict mode, which permits
  extra fields. Extending strict validation to all endpoints is open follow-up
  work (see the tracker).
