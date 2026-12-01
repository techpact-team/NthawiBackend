BEGIN;
-- CreateTable
CREATE TABLE "organisations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "business_type" TEXT,
    "contact_email" TEXT NOT NULL,
    "contact_phone" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'Africa/Blantyre',
    "currency" TEXT NOT NULL DEFAULT 'MWK',
    "logo_key" TEXT,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "onboarding_completed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "organisations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "joined_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "actor_user_id" UUID,
    "action" TEXT NOT NULL,
    "resource_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscription_plans" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" TEXT NOT NULL,
    "price_minor" INTEGER,
    "currency" TEXT NOT NULL DEFAULT 'MWK',
    "employee_limit" INTEGER,
    "workplace_limit" INTEGER,
    "billing_interval" TEXT NOT NULL DEFAULT 'MONTHLY',
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',

    CONSTRAINT "subscription_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "subscriptions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'TRIAL',
    "trial_ends_at" TIMESTAMPTZ(3),
    "period_start" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "period_end" TIMESTAMPTZ(3),
    "price_snapshot_minor" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "organisations_slug_key" ON "organisations"("slug");

-- CreateIndex
CREATE INDEX "memberships_user_id_idx" ON "memberships"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_organisation_id_user_id_key" ON "memberships"("organisation_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_organisation_id_id_key" ON "memberships"("organisation_id", "id");

-- CreateIndex
CREATE INDEX "audit_logs_organisation_id_created_at_idx" ON "audit_logs"("organisation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "subscription_plans_name_version_key" ON "subscription_plans"("name", "version");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_organisation_id_key" ON "subscriptions"("organisation_id");

-- CreateIndex
CREATE UNIQUE INDEX "subscriptions_organisation_id_id_key" ON "subscriptions"("organisation_id", "id");

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_organisation_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "subscription_plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE memberships ADD CHECK(role IN ('OWNER','SUPERVISOR','EMPLOYEE')), ADD CHECK(status IN ('ACTIVE','INACTIVE'));
ALTER TABLE organisations ADD CHECK(status IN ('ACTIVE','SUSPENDED','CANCELLED'));
ALTER TABLE subscription_plans ADD CHECK(price_minor >= 0 AND employee_limit >= 0 AND workplace_limit >= 0);
ALTER TABLE subscriptions ADD CHECK(price_snapshot_minor >= 0), ADD CHECK(status IN ('TRIAL','ACTIVE','PAST_DUE','EXPIRED','CANCELLED'));
ALTER TABLE audit_logs ADD FOREIGN KEY(actor_user_id) REFERENCES users(id) ON DELETE RESTRICT;

CREATE FUNCTION ws_org() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.organisation_id',true),'')::uuid $$;
CREATE FUNCTION ws_user() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id',true),'')::uuid $$;
ALTER TABLE organisations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organisations FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON organisations USING(id=ws_org()) WITH CHECK(id=ws_org());
CREATE POLICY my_workspaces ON organisations FOR SELECT USING(ws_org() IS NULL AND EXISTS(
  SELECT FROM memberships m WHERE m.organisation_id=organisations.id AND m.user_id=ws_user() AND m.status='ACTIVE'
));
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['memberships','subscriptions','audit_logs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('CREATE POLICY workspace ON %I USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org())',t);
  END LOOP;
END $$;
CREATE POLICY my_memberships ON memberships FOR SELECT USING(ws_org() IS NULL AND user_id=ws_user() AND status='ACTIVE');
GRANT SELECT,INSERT,UPDATE ON organisations,memberships,subscriptions TO worksure_app;
GRANT SELECT,INSERT ON audit_logs TO worksure_app;
GRANT SELECT ON subscription_plans TO worksure_app;
INSERT INTO subscription_plans(name,employee_limit,price_minor) VALUES
 ('Micro',3,500000),('Starter',10,1250000),('Growth',25,2500000),('Business',50,4500000),('Enterprise',NULL,NULL);
COMMIT;
