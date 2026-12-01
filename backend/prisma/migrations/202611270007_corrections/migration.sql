BEGIN;
-- CreateTable
CREATE TABLE "attendance_corrections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "planned_shift_id" UUID NOT NULL,
    "attendance_session_id" UUID,
    "prior_version" INTEGER NOT NULL,
    "original_check_in_at" TIMESTAMPTZ(3),
    "original_check_out_at" TIMESTAMPTZ(3),
    "requested_by" UUID NOT NULL,
    "correction_type" TEXT NOT NULL,
    "proposed_check_in_at" TIMESTAMPTZ(3),
    "proposed_check_out_at" TIMESTAMPTZ(3),
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reviewed_by" UUID,
    "review_comment" TEXT,
    "reviewed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_corrections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "attendance_corrections_organisation_id_status_created_at_idx" ON "attendance_corrections"("organisation_id", "status", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_corrections_organisation_id_employee_id_workplac_key" ON "attendance_corrections"("organisation_id", "employee_id", "workplace_id", "planned_shift_id", "id");
ALTER TABLE attendance_corrections ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id)
 REFERENCES planned_shifts(organisation_id,employee_id,workplace_id,id),
 ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id,attendance_session_id)
 REFERENCES attendance_sessions(organisation_id,employee_id,workplace_id,planned_shift_id,id),
 ADD FOREIGN KEY(requested_by) REFERENCES users(id), ADD FOREIGN KEY(reviewed_by) REFERENCES users(id),
 ADD CHECK(reviewed_by<>requested_by), ADD CHECK(status IN ('pending','approved','rejected')),
 ADD CHECK((status='pending')=(reviewed_at IS NULL AND reviewed_by IS NULL));
ALTER TABLE attendance_events ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id,correction_id)
 REFERENCES attendance_corrections(organisation_id,employee_id,workplace_id,planned_shift_id,id);
CREATE UNIQUE INDEX one_pending_per_shift ON attendance_corrections(planned_shift_id) WHERE status='pending';
ALTER TABLE attendance_corrections ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_corrections FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON attendance_corrections USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org());
GRANT SELECT,INSERT,UPDATE ON attendance_corrections TO worksure_app;
COMMIT;
