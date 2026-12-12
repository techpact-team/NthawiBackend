# Workforce and attendance invariants (Phase 43)

This document consolidates the requested `WORKFORCE-RELIABILITY.md` and
`ATTENDANCE-INVARIANTS.md`. Each invariant names the mechanism that enforces it
and the test that verifies it.

## 1. Employee creation failure: verified root cause

**Symptom.** Owners adding an employee saw “Refresh the page to see the latest
information.”

**Where the text comes from.** That sentence is the frontend's copy for the
generic API error code `CONFLICT`. The backend never sends it.

**Reproduction.** The same probe was run against the pre-Phase-43 source
(`ca43296`, application code identical to `main` at `a3d5877`) and against the
candidate, using an isolated PostgreSQL/PostGIS database:

| Scenario | Pre-Phase-43 response | Candidate response |
|---|---|---|
| 4th employee on the Micro trial (limit 3) | 409 `CONFLICT` | 409 `EMPLOYEE_LIMIT_REACHED` |
| Email already used in the organisation | 409 `CONFLICT` (raw Prisma P2002) | 409 `EMPLOYEE_EMAIL_EXISTS` |
| Same form submitted twice | 201, then 409 `CONFLICT` | 201, then 409 `EMPLOYEE_EMAIL_EXISTS`, or one employee replayed when `clientRequestId` is sent |
| Client-supplied duplicate employee code | 409 `CONFLICT` | 409 `EMPLOYEE_ID_CONFLICT` |
| Unknown or foreign workplace / schedule | 404 `NOT_FOUND` | 409 `WORKPLACE_UNAVAILABLE` / `SCHEDULE_UNAVAILABLE` |

**Root cause.** Four different business conditions all collapsed into the same
bare `409 CONFLICT`. `allowance()` threw an unclassified `ConflictException`,
and uniqueness was enforced only by database indexes, whose P2002 errors map to
`CONFLICT`. The frontend therefore could not tell the user what to do.

**The production occurrence.** The screenshot from 10 December 2026 shows an
organisation with exactly three employees adding a fourth, with a new email and
no workplace. New organisations start on the Micro trial, which allows three
employees, so this matches the allowance case.

Production logs and the organisation's actual plan were not available. The
plan is therefore inferred, not observed. The request ID of any future
occurrence identifies the classification directly.

**Not a cause.**
- The frontend never sends `employeeCode` on creation, so stale client codes
  were ruled out.
- The employee-number sequence is transactional and skips existing codes.

## 2. Employee invariants

| Invariant | Enforcement | Verified by |
|---|---|---|
| Creations in one organisation are serialised | `POST /employees` takes `FOR NO KEY UPDATE` on the organisation row. Every other tenant transaction takes `FOR SHARE`, which conflicts with it. | `phase41` concurrent IDs; `employee-lifecycle` concurrent quota |
| Employee codes are unique per organisation, sequential, never reused, and independent per organisation | `organisations.next_employee_number` is incremented in the same transaction; generated codes skip any existing code (including removed employees'); unique index `(organisation_id, employee_number)` | `phase41` (5 concurrent, two organisations, no reuse after removal); `employee-lifecycle` (rollback does not consume a number; legacy codes stay reserved) |
| Codes are immutable on edit | The `save()` update path never writes `employeeCode` | `phase41`; `employee-lifecycle` |
| Email is normalised (trimmed, lower-case) and unique among non-removed employees of an organisation | Normalised in `save()`; database `CHECK email = lower(trim(email))`; partial unique index; explicit pre-check returns `EMPLOYEE_EMAIL_EXISTS` | `employee-lifecycle` (mixed-case duplicate) |
| Concurrent edits that set the same email produce one success and one `EMPLOYEE_EMAIL_EXISTS` | The unique-index violation is classified by caller context, because Prisma reports `target: null` for this index | `employee-lifecycle` (5 racing rounds; a mutation check confirmed the test fails without the classification) |
| When enforced (`EMPLOYEE_LIMIT_ENFORCED=true`), the plan allowance counts `invited` and `active` employees, not `deactivated` or `removed` | `allowance()` locks the subscription row and then counts | `employee-lifecycle` (3 racing creations at 2/3 give exactly one success; deactivation frees a slot; reactivation at the limit is refused; removal frees a slot) |
| During the free pilot (the default), creation and reactivation ignore the plan employee limit, and the subscription reports `employeeLimitEnforced: false` | `allowance()` still takes the subscription row lock, then returns before counting. Workplace limits are unchanged | `employee-lifecycle` (7 employees on Micro, including 3 racing creations with distinct codes; reactivation past the limit; once enforcement resumes, creation and reactivation return `EMPLOYEE_LIMIT_REACHED` and existing employees remain) |
| A failed creation leaves no partial writes | A single interactive transaction for the employee, assignments, invitation, auth mail, outbox and audit | `employee-lifecycle` (counts of all six tables unchanged after 5 failure classes) |
| A creation retry with the same `clientRequestId` returns the original employee | Unique `(organisation_id, create_request_id)` plus an HMAC fingerprint of the request; replay is resolved before the allowance check | `phase41` Phase 43 test (concurrent replay; replay at full quota) |
| The same `clientRequestId` with a different body, or after removal, is refused | Fingerprint comparison; removal clears the fingerprint (a database `CHECK` couples the two columns) | `phase41`; `phase37-upgrade.sh` (database enforcement) |
| Workplace and schedule must be active and in the same organisation | Checked before any write | `employee-lifecycle` (foreign organisation's IDs); `employee-data` |
| An accepted employee's email cannot be changed | `EMPLOYEE_EMAIL_LOCKED` | `employee-lifecycle` |
| Only invited, unaccepted employees can be (re-)invited | `EMPLOYEE_NOT_INVITABLE` (new) | `employee-lifecycle` (active and deactivated) |
| Resending replaces pending emailed invitations; shared links preserve them | `Invitations.issue` | `employee-lifecycle`; `phase40-invitation` |
| Removing an employee never deletes or disables the global user account | `remove()` only anonymises the employee row and deactivates this organisation's membership | `employee-lifecycle` (the user remains owner of another organisation and can sign in) |
| A shared link cannot claim an existing identity without its password | `redeem()` verifies the existing password | `employee-lifecycle` |
| Only owners administer employees | `requireRole(c, 'OWNER')` in `save`, `setActive`, `remove`, `invite` | `employee-lifecycle` (supervisor gets 403 and nothing changes) |

**Retry policy.** No server-side automatic retry was added. Creation is
serialised by the organisation lock, so deadlocks and serialisation failures
are not expected.

A Prisma P2034 (write conflict or deadlock) on any endpoint is returned as 409
`CONCURRENT_UPDATE`. That code is safe to retry with the same body (and the
same `clientRequestId` for creation). Permanent validation and uniqueness
failures are never retried.

## 3. Attendance invariants

| Invariant | Enforcement | Verified by |
|---|---|---|
| One attendance attempt per `(organisation, employee, clientRequestId)` | Unique index; the employee row is locked `FOR UPDATE` before the idempotency lookup | `offline-sync` (4 concurrent identical submissions give 1 attempt and 1 session) |
| An identical retry returns the original receipt | The receipt is persisted with the attempt; the lookup precedes all evaluation, including location freshness | `offline-sync`; `attendance-security` |
| A reused request ID with a different payload or action is refused | HMAC fingerprint; 409 `ATTENDANCE_REQUEST_CONFLICT` (previously a bare `CONFLICT`) | `offline-sync`; `attendance-security` |
| Request IDs are scoped to the employee | Lookup and unique key include the employee | `offline-sync` (another employee gets 404 on the receipt and an independent attempt) |
| Only one open session per employee, and one session per shift | Partial unique index `one_open_attendance_per_employee`; unique `one_session_per_shift`; explicit `duplicate_check_in` | `offline-sync`; `phase41` |
| Check-out completes a session exactly once, never before check-in | The open session is locked `FOR UPDATE`; update guarded by `sessionStatus: 'OPEN'` | `offline-sync` (2 concurrent check-outs); `workforce` |
| Inactive or deactivated employees cannot register attendance | `inactive_employee` receipt; deactivation also sets the membership inactive, so requests get 403 | `phase41`; `offline-sync` |
| Location must be fresh (at most 120 s old, at most 30 s ahead), inside the radius, and accurate enough | `freshCapture`, PostGIS `ST_Distance` on geography (metres), `geofence()` | `workforce` (outside boundary, freshness, accuracy); `offline-sync` (10-minute-old capture becomes `stale_location` / `REVIEW_REQUIRED`) |
| QR and PIN are tied to the organisation and workplace; PIN guessing is limited | QR digest lookup scoped to the organisation; Argon2 PIN hash with pepper; 8 failures per employee per 15 min, after which even the correct PIN is refused | `workforce`; `offline-sync` (new: limit reached, PIN never echoed) |
| Device verification (WebAuthn) is required when policy is `required` | `verifyAttendance`: single-use challenges bound to the credential and location, revocation, pending approval | `attendance-security`; `device-registration` |
| Historical shifts survive schedule and workplace changes | `reconcileFutureShifts` deletes only unattended `PLANNED` shifts from today forward; attended shifts keep their snapshot | `phase41` (schedule edit after check-in; reassignment) |
| Eligibility outcomes are distinct | `diagnoseNoCheckInShift`: `missing_schedule_assignment`, `no_scheduled_shift` (rest day), `clock_in_window_not_open`, `clock_in_window_closed`, `duplicate_check_in`, `workplace_not_assigned` | `phase41` eligibility test |
| Dashboard and analytics counts are clock-independent and separate shifts, employees and sessions | Phase 41 analytics; the fixture was corrected in `ca43296` | `phase41` analytics test |

## 4. Known limitations (not changed in this release)

1. **Late arrival after midnight on a reassignment boundary.**
   - Check-in validates the workplace assignment on the site's current local
     day; check-out uses the shift's work date.
   - Edge case: an employee arrives after midnight for an overnight shift whose
     work date is the last day before a workplace reassignment. They receive
     `workplace_not_assigned`.
   - This is rare, and correcting it changes check-in semantics. The employee
     can submit a correction instead.
2. **No daylight-saving coverage.**
   - Africa/Blantyre has no daylight saving.
   - All instants are computed in PostgreSQL with IANA zones
     (`AT TIME ZONE w.timezone`), and the Phase 41 suite covers a
     UTC+14 / UTC-5 split.
   - There is no dedicated DST-transition test.
3. **Browser GPS is evidence, not proof.** It can be spoofed. Device
   verification (WebAuthn) and workplace QR/PIN reduce the risk; they do not
   eliminate it.
