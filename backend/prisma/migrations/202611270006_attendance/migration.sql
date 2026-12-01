BEGIN;
-- CreateTable
CREATE TABLE "attendance_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID,
    "planned_shift_id" UUID,
    "action" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "client_request_id" UUID NOT NULL,
    "request_fingerprint" TEXT NOT NULL,
    "server_received_at" TIMESTAMPTZ(3) NOT NULL,
    "device_captured_at" TIMESTAMPTZ(3) NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "accuracy_metres" DOUBLE PRECISION NOT NULL,
    "distance_metres" DOUBLE PRECISION,
    "configured_radius_metres" INTEGER,
    "max_accuracy_metres" INTEGER,
    "credential_version" INTEGER,
    "policy_version" INTEGER,
    "verification_result" TEXT NOT NULL,
    "rejection_reason" TEXT,
    "receipt" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "planned_shift_id" UUID NOT NULL,
    "work_date" DATE NOT NULL,
    "check_in_at" TIMESTAMPTZ(3) NOT NULL,
    "check_out_at" TIMESTAMPTZ(3),
    "gross_duration_seconds" INTEGER,
    "minutes_after_start" INTEGER NOT NULL,
    "session_status" TEXT NOT NULL,
    "arrival_status" TEXT NOT NULL,
    "departure_status" TEXT NOT NULL DEFAULT 'NOT_RECORDED',
    "record_version" INTEGER NOT NULL DEFAULT 1,
    "check_in_method" TEXT NOT NULL,
    "check_out_method" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attendance_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "planned_shift_id" UUID NOT NULL,
    "attendance_attempt_id" UUID,
    "correction_id" UUID,
    "event_type" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "verification_method" TEXT NOT NULL,
    "actor_user_id" UUID NOT NULL,
    "adjustment_data" JSONB,

    CONSTRAINT "attendance_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "resource_id" UUID NOT NULL,
    "recipient_membership_id" UUID,
    "workplace_id" UUID,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "available_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "attendance_attempts_organisation_id_server_received_at_idx" ON "attendance_attempts"("organisation_id", "server_received_at");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_attempts_organisation_id_employee_id_client_requ_key" ON "attendance_attempts"("organisation_id", "employee_id", "client_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_attempts_organisation_id_employee_id_workplace_i_key" ON "attendance_attempts"("organisation_id", "employee_id", "workplace_id", "planned_shift_id", "id");

-- CreateIndex
CREATE INDEX "attendance_sessions_organisation_id_work_date_session_statu_idx" ON "attendance_sessions"("organisation_id", "work_date", "session_status");

-- CreateIndex
CREATE UNIQUE INDEX "one_session_per_shift" ON "attendance_sessions"("organisation_id", "employee_id", "workplace_id", "planned_shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_sessions_organisation_id_employee_id_workplace_i_key" ON "attendance_sessions"("organisation_id", "employee_id", "workplace_id", "planned_shift_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "attendance_events_attendance_attempt_id_key" ON "attendance_events"("attendance_attempt_id");

-- CreateIndex
CREATE INDEX "attendance_events_organisation_id_employee_id_planned_shift_idx" ON "attendance_events"("organisation_id", "employee_id", "planned_shift_id");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_organisation_id_kind_resource_id_key" ON "outbox_events"("organisation_id", "kind", "resource_id");

-- AddForeignKey
ALTER TABLE "attendance_sessions" ADD CONSTRAINT "attendance_sessions_organisation_id_employee_id_workplace__fkey" FOREIGN KEY ("organisation_id", "employee_id", "workplace_id", "planned_shift_id") REFERENCES "planned_shifts"("organisation_id", "employee_id", "workplace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE attendance_attempts ADD FOREIGN KEY(organisation_id,employee_id) REFERENCES employees(organisation_id,id),
 ADD FOREIGN KEY(organisation_id,workplace_id) REFERENCES workplaces(organisation_id,id),
 ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id) REFERENCES planned_shifts(organisation_id,employee_id,workplace_id,id),
 ADD CHECK(action IN ('CHECK_IN','CHECK_OUT') AND method IN ('QR','PIN')),
 ADD CHECK(verification_result IN ('ACCEPTED','REVIEW_REQUIRED','REJECTED')),
 ADD CHECK(latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180 AND accuracy_metres BETWEEN 0 AND 10000),
 ADD CHECK(planned_shift_id IS NULL OR workplace_id IS NOT NULL);
ALTER TABLE attendance_events ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id)
 REFERENCES planned_shifts(organisation_id,employee_id,workplace_id,id),
 ADD FOREIGN KEY(organisation_id,employee_id,workplace_id,planned_shift_id,attendance_attempt_id)
 REFERENCES attendance_attempts(organisation_id,employee_id,workplace_id,planned_shift_id,id),
 ADD FOREIGN KEY(actor_user_id) REFERENCES users(id), ADD CHECK(num_nonnulls(attendance_attempt_id,correction_id)=1);
ALTER TABLE attendance_sessions ADD CHECK(check_out_at >= check_in_at),
 ADD CHECK((session_status='COMPLETED' AND check_out_at IS NOT NULL AND gross_duration_seconds= floor(extract(epoch FROM check_out_at-check_in_at)) AND gross_duration_seconds IS NOT NULL)
 OR (session_status IN ('OPEN','INCOMPLETE') AND check_out_at IS NULL AND gross_duration_seconds IS NULL) OR session_status='VOIDED'),
 ADD CHECK(arrival_status IN ('ON_TIME','LATE','NOT_RECORDED') AND departure_status IN ('ON_TIME','EARLY_DEPARTURE','LATE_DEPARTURE','NOT_RECORDED'));
CREATE UNIQUE INDEX one_open_attendance_per_employee ON attendance_sessions(organisation_id,employee_id) WHERE session_status='OPEN';
ALTER TABLE outbox_events ADD FOREIGN KEY(organisation_id) REFERENCES organisations(id),
 ADD FOREIGN KEY(organisation_id,recipient_membership_id) REFERENCES memberships(organisation_id,id),
 ADD FOREIGN KEY(organisation_id,workplace_id) REFERENCES workplaces(organisation_id,id);
DO $$ DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['attendance_attempts','attendance_sessions','attendance_events','outbox_events'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY workspace ON %I USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org())',t);
 EXECUTE format('GRANT SELECT,INSERT ON %I TO worksure_app',t);
END LOOP; END $$;
GRANT UPDATE ON attendance_sessions,outbox_events TO worksure_app;
GRANT UPDATE(latitude,longitude) ON attendance_attempts TO worksure_app;
COMMIT;
