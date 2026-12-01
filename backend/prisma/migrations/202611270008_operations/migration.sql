BEGIN;
-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "membership_id" UUID NOT NULL,
    "workplace_id" UUID,
    "outbox_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "subscription_id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "amount_minor" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'MWK',
    "reference" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'awaiting_confirmation',
    "confirmed_by" UUID,
    "reviewed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stored_files" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organisation_id" UUID NOT NULL,
    "object_key" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "content_type" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stored_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notifications_organisation_id_membership_id_created_at_idx" ON "notifications"("organisation_id", "membership_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_organisation_id_outbox_id_membership_id_key" ON "notifications"("organisation_id", "outbox_id", "membership_id");

-- CreateIndex
CREATE INDEX "payment_records_organisation_id_created_at_idx" ON "payment_records"("organisation_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "payment_records_method_reference_key" ON "payment_records"("method", "reference");

-- CreateIndex
CREATE UNIQUE INDEX "stored_files_object_key_key" ON "stored_files"("object_key");
ALTER TABLE outbox_events ADD UNIQUE(organisation_id,id);
ALTER TABLE notifications ADD FOREIGN KEY(organisation_id,outbox_id) REFERENCES outbox_events(organisation_id,id),
 ADD FOREIGN KEY(organisation_id,membership_id) REFERENCES memberships(organisation_id,id),
 ADD FOREIGN KEY(organisation_id,workplace_id) REFERENCES workplaces(organisation_id,id);
ALTER TABLE payment_records ADD FOREIGN KEY(organisation_id,subscription_id) REFERENCES subscriptions(organisation_id,id),
 ADD FOREIGN KEY(plan_id) REFERENCES subscription_plans(id), ADD FOREIGN KEY(confirmed_by) REFERENCES users(id),
 ADD CHECK(amount_minor >= 0 AND status IN ('confirmed','rejected','awaiting_confirmation'));
ALTER TABLE stored_files ADD FOREIGN KEY(organisation_id) REFERENCES organisations(id), ADD CHECK(size_bytes>=0);
DO $$ DECLARE t text; BEGIN
FOREACH t IN ARRAY ARRAY['notifications','payment_records','stored_files'] LOOP
 EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format('CREATE POLICY workspace ON %I USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org())',t);
 EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I TO worksure_app',t);
END LOOP; END $$;
CREATE INDEX outbox_due ON outbox_events(organisation_id,available_at) WHERE processed_at IS NULL;
-- Metadata directory: a live MFA session is mandatory, including on direct SQL invocation.
CREATE FUNCTION ws_admin_directory(sid uuid) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE
SET search_path=pg_catalog,public AS $$
 SELECT o.id FROM public.organisations o WHERE EXISTS(
 SELECT FROM public.sessions s JOIN public.platform_admins p ON p.user_id=s.user_id JOIN public.users u ON u.id=s.user_id
 WHERE s.id=sid AND s.mfa_verified AND s.revoked_at IS NULL AND s.expires_at>now() AND p.status='ACTIVE' AND u.status='ACTIVE')
$$;
REVOKE ALL ON FUNCTION ws_admin_directory(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ws_admin_directory(uuid) TO worksure_app;
COMMIT;
