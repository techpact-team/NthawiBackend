
-- Phase 41: Production reliability, workforce lifecycle, analytics indexes,
-- automatic employee identifiers, correction idempotency, and Super Admin onboarding.
-- Additive and non-destructive: preserves existing production records and audit trails.

BEGIN;

-- 1. Allow runtime role to delete unattended future planned_shifts during schedule/assignment reconciliation.
GRANT DELETE ON planned_shifts TO worksure_app;

-- 2. Organisation-specific persistent monotonic employee sequence.
ALTER TABLE "organisations"
  ADD COLUMN "next_employee_number" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "organisations"
  ADD CONSTRAINT "organisations_next_employee_number_check"
  CHECK ("next_employee_number" >= 1);

-- Temporarily remove forced RLS so the table-owning migration role
-- can backfill employee sequences across all organisations.
-- RLS remains enabled for ordinary application users.
ALTER TABLE "organisations" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "employees" NO FORCE ROW LEVEL SECURITY;

-- Preserve existing employee identifiers and initialise the next sequence.
UPDATE "organisations" o
SET "next_employee_number" = GREATEST(
  1,
  COALESCE((
    SELECT MAX(
      substring(e."employee_number" FROM '^EMP-(\d{1,9})$')::integer
    )
    FROM "employees" e
    WHERE e."organisation_id" = o."id"
      AND e."employee_number" ~ '^EMP-\d{1,9}$'
  ), 0) + 1
);

-- Restore forced row-level security before continuing.
ALTER TABLE "employees" FORCE ROW LEVEL SECURITY;
ALTER TABLE "organisations" FORCE ROW LEVEL SECURITY;

-- 3. Employee permanent removal: nullable email on removed rows + partial email uniqueness.
ALTER TABLE "employees"
  ADD COLUMN "removed_at" TIMESTAMPTZ(3);

ALTER TABLE "employees"
  ALTER COLUMN "email" DROP NOT NULL;

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.employees'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) LIKE '%status%'
        OR pg_get_constraintdef(oid) LIKE '%email%'
      )
  LOOP
    EXECUTE format(
      'ALTER TABLE public.employees DROP CONSTRAINT %I',
      c.conname
    );
  END LOOP;
END $$;

ALTER TABLE "employees"
  ADD CONSTRAINT "employees_status_check"
  CHECK ("status" IN ('active', 'invited', 'deactivated', 'removed'));

ALTER TABLE "employees"
  ADD CONSTRAINT "employees_email_check"
  CHECK (
    ("status" = 'removed' AND "email" IS NULL)
    OR (
      "status" <> 'removed'
      AND "email" IS NOT NULL
      AND "email" = lower(trim("email"))
    )
  );

DROP INDEX IF EXISTS "employees_organisation_id_email_key";

CREATE UNIQUE INDEX "employees_organisation_id_email_active_key"
  ON "employees"("organisation_id", "email")
  WHERE "status" <> 'removed' AND "email" IS NOT NULL;

CREATE INDEX "employees_organisation_id_status_idx"
  ON "employees"("organisation_id", "status");

-- 4. Correction request idempotency support.
ALTER TABLE "attendance_corrections"
  ADD COLUMN "client_request_id" UUID,
  ADD COLUMN "request_fingerprint" TEXT;

CREATE UNIQUE INDEX "attendance_corrections_idempotency_key"
  ON "attendance_corrections"(
    "organisation_id",
    "employee_id",
    "client_request_id"
  )
  WHERE "client_request_id" IS NOT NULL;

-- 5. Analytics & dashboard reporting indexes.
CREATE INDEX "planned_shifts_organisation_id_scheduled_start_at_idx"
  ON "planned_shifts"("organisation_id", "scheduled_start_at");

CREATE INDEX "attendance_sessions_organisation_id_work_date_employee_id_idx"
  ON "attendance_sessions"(
    "organisation_id",
    "work_date",
    "employee_id"
  );

-- 6. Super Admin lifecycle, invitation onboarding, recovery tokens, and audit extensions.
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.auth_tokens'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%purpose%'
  LOOP
    EXECUTE format(
      'ALTER TABLE public.auth_tokens DROP CONSTRAINT %I',
      c.conname
    );
  END LOOP;
END $$;

ALTER TABLE "auth_tokens"
  ADD CONSTRAINT "auth_tokens_purpose_check"
  CHECK ("purpose" IN ('ACTIVATE', 'RESET', 'PLATFORM_RESET'));

ALTER TABLE "platform_admins"
  ALTER COLUMN "encrypted_secret" DROP NOT NULL,
  ADD COLUMN "invited_by" UUID REFERENCES "users"("id") ON DELETE RESTRICT,
  ADD COLUMN "activated_at" TIMESTAMPTZ(3),
  ADD COLUMN "revoked_at" TIMESTAMPTZ(3),
  ADD COLUMN "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

UPDATE "platform_admins"
SET "activated_at" = "created_at"
WHERE "status" = 'ACTIVE'
  AND "activated_at" IS NULL;

ALTER TABLE "platform_admins"
  ADD CONSTRAINT "platform_admins_status_check"
  CHECK (
    "status" IN (
      'PENDING_ENROLMENT',
      'ACTIVE',
      'SUSPENDED',
      'REVOKED'
    )
  ),
  ADD CONSTRAINT "platform_admins_active_secret_check"
  CHECK ("status" <> 'ACTIVE' OR "encrypted_secret" IS NOT NULL);

GRANT SELECT, INSERT, UPDATE(
  "status",
  "encrypted_secret",
  "last_counter",
  "activated_at",
  "revoked_at",
  "updated_at"
)
ON "platform_admins" TO worksure_app;

ALTER TABLE "platform_auth_audit"
  ADD COLUMN "actor_user_id" UUID REFERENCES "users"("id") ON DELETE RESTRICT,
  ADD COLUMN "target_user_id" UUID REFERENCES "users"("id") ON DELETE RESTRICT,
  ADD COLUMN "metadata" JSONB;

CREATE INDEX "platform_auth_audit_created_at_idx"
  ON "platform_auth_audit"("created_at" DESC);

GRANT SELECT, INSERT ON "platform_auth_audit" TO worksure_app;

CREATE TABLE "platform_admin_invitations" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "email" TEXT NOT NULL,
  "full_name" TEXT NOT NULL,
  "invited_by" UUID REFERENCES "users"("id") ON DELETE RESTRICT,
  "token_hash" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "accepted_at" TIMESTAMPTZ(3),
  "revoked_at" TIMESTAMPTZ(3),
  "user_id" UUID REFERENCES "users"("id") ON DELETE RESTRICT,
  "encrypted_pending_secret" TEXT,
  "email_verified_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "platform_admin_invitations_pkey"
    PRIMARY KEY ("id"),

  CONSTRAINT "platform_admin_invitations_email_check"
    CHECK ("email" = lower(trim("email"))),

  CONSTRAINT "platform_admin_invitations_kind_check"
    CHECK ("kind" IN ('bootstrap', 'invite')),

  CONSTRAINT "platform_admin_invitations_status_check"
    CHECK ("status" IN ('pending', 'accepted', 'revoked', 'expired'))
);

CREATE UNIQUE INDEX "platform_admin_invitations_token_hash_key"
  ON "platform_admin_invitations"("token_hash");

CREATE INDEX "platform_admin_invitations_email_status_idx"
  ON "platform_admin_invitations"("email", "status");

GRANT SELECT, INSERT, UPDATE
  ON "platform_admin_invitations" TO worksure_app;

COMMIT;
