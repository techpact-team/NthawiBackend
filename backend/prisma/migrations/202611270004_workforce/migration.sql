BEGIN;
-- CreateTable
CREATE TABLE "employees" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "membership_id" UUID,
    "employee_number" TEXT NOT NULL,
    "full_name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "phone" TEXT,
    "job_title" TEXT NOT NULL,
    "role" TEXT NOT NULL DEFAULT 'employee',
    "employment_start_date" DATE NOT NULL DEFAULT CURRENT_DATE,
    "employment_end_date" DATE,
    "status" TEXT NOT NULL DEFAULT 'invited',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "employees_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workplaces" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "address" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "radius_metres" INTEGER NOT NULL DEFAULT 50,
    "max_accuracy_metres" INTEGER NOT NULL DEFAULT 50,
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Blantyre',
    "policy_version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'active',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workplaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workplace_credentials" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "qr_token_digest" TEXT NOT NULL,
    "qr_token_ciphertext" TEXT NOT NULL,
    "pin_hash" TEXT NOT NULL,
    "credential_version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revoked_at" TIMESTAMPTZ(3),

    CONSTRAINT "workplace_credentials_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "supervisor_workplaces" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "membership_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,

    CONSTRAINT "supervisor_workplaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "employee_workplaces" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "workplace_id" UUID NOT NULL,
    "effective_from" DATE NOT NULL,
    "effective_to" DATE,
    "is_primary" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "employee_workplaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invitations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "employee_id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "accepted_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invitations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "employees_organisation_id_id_key" ON "employees"("organisation_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "employees_organisation_id_membership_id_key" ON "employees"("organisation_id", "membership_id");

-- CreateIndex
CREATE UNIQUE INDEX "employees_organisation_id_employee_number_key" ON "employees"("organisation_id", "employee_number");

-- CreateIndex
CREATE UNIQUE INDEX "employees_organisation_id_email_key" ON "employees"("organisation_id", "email");

-- CreateIndex
CREATE UNIQUE INDEX "workplaces_organisation_id_id_key" ON "workplaces"("organisation_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "workplace_credentials_organisation_id_workplace_id_credenti_key" ON "workplace_credentials"("organisation_id", "workplace_id", "credential_version");

-- CreateIndex
CREATE UNIQUE INDEX "supervisor_workplaces_organisation_id_membership_id_workpla_key" ON "supervisor_workplaces"("organisation_id", "membership_id", "workplace_id");

-- CreateIndex
CREATE INDEX "employee_workplaces_organisation_id_employee_id_effective_f_idx" ON "employee_workplaces"("organisation_id", "employee_id", "effective_from");

-- CreateIndex
CREATE UNIQUE INDEX "invitations_token_hash_key" ON "invitations"("token_hash");

-- CreateIndex
CREATE INDEX "invitations_organisation_id_employee_id_idx" ON "invitations"("organisation_id", "employee_id");

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employees" ADD CONSTRAINT "employees_organisation_id_membership_id_fkey" FOREIGN KEY ("organisation_id", "membership_id") REFERENCES "memberships"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workplaces" ADD CONSTRAINT "workplaces_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "workplace_credentials" ADD CONSTRAINT "workplace_credentials_organisation_id_workplace_id_fkey" FOREIGN KEY ("organisation_id", "workplace_id") REFERENCES "workplaces"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supervisor_workplaces" ADD CONSTRAINT "supervisor_workplaces_organisation_id_workplace_id_fkey" FOREIGN KEY ("organisation_id", "workplace_id") REFERENCES "workplaces"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "supervisor_workplaces" ADD CONSTRAINT "supervisor_workplaces_organisation_id_membership_id_fkey" FOREIGN KEY ("organisation_id", "membership_id") REFERENCES "memberships"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_workplaces" ADD CONSTRAINT "employee_workplaces_organisation_id_employee_id_fkey" FOREIGN KEY ("organisation_id", "employee_id") REFERENCES "employees"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "employee_workplaces" ADD CONSTRAINT "employee_workplaces_organisation_id_workplace_id_fkey" FOREIGN KEY ("organisation_id", "workplace_id") REFERENCES "workplaces"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_organisation_id_employee_id_fkey" FOREIGN KEY ("organisation_id", "employee_id") REFERENCES "employees"("organisation_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE employees ADD CHECK(status IN ('active','invited','deactivated')), ADD CHECK(role IN ('employee','supervisor')),
  ADD CHECK(email=lower(trim(email))), ADD CHECK(employment_end_date >= employment_start_date);
ALTER TABLE workplaces ADD CHECK(latitude BETWEEN -90 AND 90 AND longitude BETWEEN -180 AND 180),
  ADD CHECK(radius_metres BETWEEN 1 AND 1000 AND max_accuracy_metres BETWEEN 1 AND 500),
  ADD CHECK(status IN ('active','inactive'));
ALTER TABLE workplace_credentials ADD CHECK((status='ACTIVE' AND revoked_at IS NULL) OR (status='REVOKED' AND revoked_at IS NOT NULL));
CREATE UNIQUE INDEX workplace_active_credentials ON workplace_credentials(workplace_id) WHERE status='ACTIVE';
CREATE UNIQUE INDEX active_qr_digest ON workplace_credentials(qr_token_digest) WHERE status='ACTIVE';
ALTER TABLE employee_workplaces ADD CHECK(effective_to >= effective_from),
  ADD EXCLUDE USING gist(organisation_id WITH =,employee_id WITH =,daterange(effective_from,effective_to,'[]') WITH &&) WHERE (is_primary);
ALTER TABLE invitations ADD CHECK(role IN ('employee','supervisor'));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['employees','workplaces','employee_workplaces','supervisor_workplaces','invitations','workplace_credentials'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY workspace ON %I USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org())',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO worksure_app',t);
  END LOOP;
END $$;
GRANT DELETE ON supervisor_workplaces, employee_workplaces TO worksure_app;
COMMIT;
