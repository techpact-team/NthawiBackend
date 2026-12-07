-- Phase 40A: durable invitation email delivery status and attendance lookup indexes.
-- Additive only. Existing rows keep their queue position and token validity.

ALTER TABLE "auth_mail"
  ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'auth',
  ADD COLUMN "organisation_id" UUID,
  ADD COLUMN "invitation_id" UUID,
  ADD COLUMN "idempotency_key" TEXT,
  ADD COLUMN "status" TEXT NOT NULL DEFAULT 'queued',
  ADD COLUMN "provider_message_id" TEXT,
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "sent_at" TIMESTAMPTZ(3),
  ADD COLUMN "accepted_at" TIMESTAMPTZ(3);

CREATE UNIQUE INDEX "auth_mail_idempotency_key_key" ON "auth_mail"("idempotency_key") WHERE "idempotency_key" IS NOT NULL;
CREATE INDEX "auth_mail_invitation_idx" ON "auth_mail"("organisation_id","invitation_id") WHERE "invitation_id" IS NOT NULL;
CREATE INDEX "auth_mail_status_available_idx" ON "auth_mail"("status","available_at");

ALTER TABLE "invitations"
  ADD COLUMN "last_sent_at" TIMESTAMPTZ(3),
  ADD COLUMN "delivery_status" TEXT NOT NULL DEFAULT 'not_sent',
  ADD COLUMN "last_failure_reason" TEXT,
  ADD COLUMN "provider_message_id" TEXT;

-- Attendance request-path lookups. These are plain btree indexes; no RLS or
-- constraint behaviour changes and no existing data is rewritten.
CREATE INDEX "attendance_attempts_employee_received_idx"
  ON "attendance_attempts"("organisation_id","employee_id","server_received_at" DESC);
CREATE INDEX "planned_shifts_attendance_lookup_idx"
  ON "planned_shifts"("organisation_id","employee_id","workplace_id","scheduled_start_at");
CREATE INDEX "attendance_sessions_employee_shift_idx"
  ON "attendance_sessions"("organisation_id","employee_id","planned_shift_id");
CREATE INDEX "personal_credentials_employee_status_idx"
  ON "personal_credentials"("organisation_id","employee_id","created_at" DESC);
