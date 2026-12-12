# Offline synchronisation: backend contract for the frontend

**Supported model: B, offline correction drafts.**

Model A (deferred verified attendance) is **not supported**, and no endpoint
accepts deferred attendance. A verified attendance attempt requires all of:

- a location captured at most 120 s before (and at most 30 s after) the
  server's own clock;
- a single-use WebAuthn challenge, when the organisation's policy is
  `required`;
- a workplace QR or PIN that is current at submission time.

None of these can be proven after the fact. An old capture sent to the
attempts endpoint is persisted as a `stale_location` / `REVIEW_REQUIRED`
receipt, never as attendance (verified in `offline-sync.integration.spec.ts`).

An action recorded offline therefore becomes an **unverified correction
request** when the device reconnects. It affects attendance only if an owner or
a supervisor scoped to the workplace approves it.

## 1. Operations that require connectivity

These cannot be performed or queued offline:

- Sign-in, sign-out, password reset and invitation acceptance.
- Device registration and replacement (WebAuthn).
- Verified clock-in and clock-out (`POST /attendance/attempts`).
- Correction review and all employer administration (employees, workplaces,
  schedules, billing).

Prepare offline capture while online. Store only what the draft needs: the
organisation ID, the employee ID, the shift's work date and timezone, the
scheduled window, and the locally captured times. Never store QR tokens, PINs,
WebAuthn material or session cookies.

## 2. Synchronisation endpoint

```
POST /api/v1/organisations/{organisationId}/corrections
Cookie: ws_session=…                 (the signed-in employee)
Origin: <APP_ORIGIN>                 (required for all writes)
X-Nthawi-Request: 1                  (required for all writes)
Idempotency-Key: <uuid>              (optional; equivalent to body clientRequestId)
Content-Type: application/json
```

Request body (`Submit` in the contract):

| Field | Type | Rules |
|---|---|---|
| `clientRequestId` | UUID | **Required by this frontend contract** (optional in the API). Generate it once when the draft is sealed and reuse it for every delivery attempt. |
| `date` | `YYYY-MM-DD` | The shift's **work date**. For an overnight shift this is the date on which it starts. |
| `type` | enum | Use `connection_failed` for offline captures. |
| `reason` | string, 5–2000 | Trimmed by the server. |
| `supportingInfo` | string ≤ 2000, optional | Appended to the reason when it differs. |
| `proposedCheckIn` | `HH:MM`, optional | Local time in the **shift's timezone**. |
| `proposedCheckOut` | `HH:MM`, optional | Local time in the shift's timezone. |

Server rules:

- At least one proposed time is required.
- No proposed time may be in the future.
- Each proposed time must fall within six hours of the shift window. For
  overnight shifts, the server picks the occurrence nearest the shift.
- Check-out must not precede check-in.
- The employee must be an active employee of the organisation in the path, and
  must have a planned shift on `date`.

Send arrival and departure in **one** correction per shift. A second correction
for the same shift is refused while the first is pending.

Success: **HTTP 201** with `CorrectionResponse`. The fields relevant to sync:

| Field | Meaning |
|---|---|
| `id` | Server correction ID. |
| `clientRequestId` | Echo of the idempotency key (`null` if none was sent). New in this release. |
| `status` | `pending` (just submitted), or `approved` / `rejected` once reviewed. **A submitted draft is never approved attendance.** |
| `date`, `proposedCheckIn`, `proposedCheckOut`, `proposedCheckInAt`, `proposedCheckOutAt` | The server's interpretation of the draft. |
| `history` | Submission and review events. |

Reconciliation: `GET /api/v1/organisations/{organisationId}/corrections/me`
lists the employee's own corrections, including `clientRequestId` and `status`.

## 3. Idempotency rules (server-enforced)

1. The key is scoped to `(organisation, employee)`. The same key from another
   employee or organisation is independent.
2. **Same key, same logical draft:** returns the existing correction with its
   current status. This holds even after review, and under concurrent delivery
   (three simultaneous deliveries produced one row).
3. **Same key, different draft:** 409 `CORRECTION_REQUEST_CONFLICT`. The
   comparison covers `date`, `type`, the trimmed reason plus supporting
   information, `proposedCheckIn` and `proposedCheckOut`. Once sealed, a draft
   must be resent byte-for-byte in those fields.
4. A database unique index on `(organisation, employee, clientRequestId)` is
   the final guarantee.

## 4. Outcome classification for the queue

| Response | Class | Required frontend behaviour |
|---|---|---|
| 201 | Done | Store `id` and `status`; mark the draft submitted (not "attended"). |
| Network error, timeout (`REQUEST_TIMEOUT` 408/504), `UNAVAILABLE` 503, `SERVER_ERROR` 500 | Retryable | Retry later with the **same key and body**. The server may already have committed; a retry returns the same correction. |
| 409 `CONCURRENT_UPDATE` | Retryable | Retry with the same key and body. |
| 429 `RATE_LIMITED` | Retryable | Back off, then retry with the same key. |
| 401 `UNAUTHENTICATED` / `SESSION_EXPIRED` | Authentication required | Keep the draft. Ask the user to sign in, then retry only if the signed-in user and organisation match the draft's owner. |
| 403 `FORBIDDEN` | Permanent for this account and organisation | Not a member, no longer an active employee, or no employee profile. Keep the draft for the user and do not retry automatically. |
| 404 `NO_SHIFT_FOR_CORRECTION` | Permanent | No planned shift on that date (for example, the schedule changed). Show the draft for manual resolution. |
| 409 `CORRECTION_ALREADY_PENDING` | Permanent | Another correction for the shift is pending. Reconcile through `/corrections/me`. |
| 409 `CORRECTION_REQUEST_CONFLICT` | Permanent (client defect) | The key was reused with a different body. Keep the draft and report it. |
| 400 `INVALID_INPUT` | Permanent | Times out of range or in the future, end before start, or invalid fields. Show the draft for editing; an edited draft needs a **new** key. |

Every error body is `{ success: false, error: { code, message }, message, requestId }`.
Keep `requestId` for support diagnostics.

## 5. Attendance attempts while online (lost-response recovery)

`POST /attendance/attempts` takes a required `clientRequestId`.

- **Retrying after a lost response:** resend the **identical** body, including
  the same `capturedAt`, credential and assertion. You can also query
  `GET /attendance/attempts/by-request/{clientRequestId}`. Both return the
  original receipt, and the retry is never re-evaluated.
- **Lookup returns 404:** the attempt was not processed. Start a new attempt
  with a fresh location, a fresh WebAuthn assertion and a **new** request ID.
- **Same request ID, different body:** 409 `ATTENDANCE_REQUEST_CONFLICT` (new
  in this release; previously a generic `CONFLICT`).
- HTTP 201 with `success: false` is a durable business rejection receipt, not a
  transport failure. Do not retry it automatically.

## 6. Security limitations the frontend must respect

- **Offline times are employee assertions.** They are unverified until a
  reviewer approves them. Never present a submitted or queued draft as recorded
  attendance.
- **Bind each draft to the user, organisation and employee it was captured
  for, and submit it only to that organisation.**
  - The server checks membership and active employment in the path's
    organisation, and attaches the draft to that employee's shift on `date`.
  - If one person is an employee of two organisations with shifts on the same
    date, the server cannot tell that a draft was meant for the other one.
- **Device and browser storage can be evicted or tampered with.** On sign-out
  or account switch, offer to clear unsent drafts.
- **Browser GPS can be spoofed.** Device verification and workplace QR/PIN
  reduce, but do not eliminate, location fraud.
- **A credential or employment revoked while the device is offline takes effect
  at synchronisation:** the queued draft is refused with 403.

## 7. Verification

`backend/test/offline-sync.integration.spec.ts` (all passing):

- **Attempts:** concurrent duplicate attempts; receipt recovery; changed-payload
  rejection; employee scoping; a stale capture is not accepted; exactly-once
  check-out; PIN guessing limit.
- **Drafts:** concurrent duplicate deliveries; header and body key
  equivalence; each permanent rejection class; approval as the only path to
  attendance; late retry after review.
- **Refusals:** unauthenticated, cross-tenant, cross-employee, owner and
  deactivated-employee submissions are refused with no writes.

Not verified by the backend:

- the frontend's queue implementation;
- service-worker behaviour;
- real-device storage eviction.

These belong to the frontend's own test plan.
