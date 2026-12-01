BEGIN;
-- CreateTable
CREATE TABLE "work_schedules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "grace_period_minutes" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "work_schedules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "schedule_days" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "day_of_week" INTEGER NOT NULL,
    "start_time" TIME(0) NOT NULL,
    "end_time" TIME(0) NOT NULL,
    "ends_next_day" BOOLEAN NOT NULL,
    "break_minutes" INTEGER NOT NULL,
    "is_working_day" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "schedule_days_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "schedule_assignments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,

    CONSTRAINT "schedule_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "planned_shifts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "work_date" DATE NOT NULL,
    "scheduled_start_at" TIMESTAMPTZ(3) NOT NULL,
    "scheduled_end_at" TIMESTAMPTZ(3) NOT NULL,
    "grace_period_minutes" INTEGER NOT NULL,
    "planned_break_minutes" INTEGER NOT NULL,
    "schedule_version" INTEGER NOT NULL,
    "timezone" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PLANNED',

    CONSTRAINT "planned_shifts_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "work_schedules_organisation_id_id_key" ON "work_schedules"("organisation_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "schedule_days_organisation_id_schedule_id_day_of_week_key" ON "schedule_days"("organisation_id", "schedule_id", "day_of_week");

-- CreateIndex
CREATE INDEX "schedule_assignments_organisation_id_employee_id_effective__idx" ON "schedule_assignments"("organisation_id", "employee_id", "effective_from");

-- CreateIndex
CREATE INDEX "planned_shifts_organisation_id_workplace_id_work_date_idx" ON "planned_shifts"("organisation_id", "workplace_id", "work_date");

-- CreateIndex
CREATE UNIQUE INDEX "planned_shifts_organisation_id_employee_id_work_date_key" ON "planned_shifts"("organisation_id", "employee_id", "work_date");

-- CreateIndex
CREATE UNIQUE INDEX "planned_shifts_organisation_id_employee_id_workplace_id_id_key" ON "planned_shifts"("organisation_id", "employee_id", "workplace_id", "id");

-- AddForeignKey
ALTER TABLE "work_schedules" ADD CONSTRAINT "work_schedules_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_days" ADD CONSTRAINT "schedule_days_organisation_id_schedule_id_fkey" FOREIGN KEY ("organisation_id", "schedule_id") REFERENCES "work_schedules"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_assignments" ADD CONSTRAINT "schedule_assignments_organisation_id_employee_id_fkey" FOREIGN KEY ("organisation_id", "employee_id") REFERENCES "employees"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "schedule_assignments" ADD CONSTRAINT "schedule_assignments_organisation_id_schedule_id_fkey" FOREIGN KEY ("organisation_id", "schedule_id") REFERENCES "work_schedules"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "planned_shifts" ADD CONSTRAINT "planned_shifts_organisation_id_employee_id_fkey" FOREIGN KEY ("organisation_id", "employee_id") REFERENCES "employees"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "planned_shifts" ADD CONSTRAINT "planned_shifts_organisation_id_workplace_id_fkey" FOREIGN KEY ("organisation_id", "workplace_id") REFERENCES "workplaces"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE schedule_days ADD CHECK(day_of_week BETWEEN 0 AND 6 AND break_minutes >= 0 AND ends_next_day = (end_time <= start_time));
ALTER TABLE work_schedules ADD CHECK(grace_period_minutes BETWEEN 0 AND 240);
ALTER TABLE planned_shifts ADD CHECK(scheduled_end_at > scheduled_start_at);
ALTER TABLE schedule_assignments ADD CHECK(effective_to >= effective_from), ADD EXCLUDE USING gist
 (organisation_id WITH =,employee_id WITH =,daterange(effective_from,effective_to,'[]') WITH &&);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['work_schedules','schedule_days','schedule_assignments','planned_shifts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY workspace ON %I USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org())',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO worksure_app',t);
  END LOOP;
END $$;
GRANT DELETE ON schedule_days,schedule_assignments TO worksure_app;
-- The scheduler discovers IDs only. It opens a separate scoped transaction per tenant.
CREATE POLICY scheduler_directory ON organisations FOR SELECT TO worksure_migrate USING(true);
CREATE FUNCTION ws_job_directory() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE
SET search_path=pg_catalog,public AS $$ SELECT id FROM public.organisations WHERE status='ACTIVE' $$;
REVOKE ALL ON FUNCTION ws_job_directory() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ws_job_directory() TO worksure_app;
COMMIT;
