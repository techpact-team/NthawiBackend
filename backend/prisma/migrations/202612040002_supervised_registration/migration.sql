BEGIN;
-- SET DEFAULT only affects future inserts. Keep enrolled tenants and their evidence intact.
ALTER TABLE organisations ALTER COLUMN attendance_security SET DEFAULT 'required';
ALTER TABLE memberships ADD COLUMN manage_attendance_credentials boolean NOT NULL DEFAULT false;
ALTER TABLE employees ADD COLUMN replacement_requested_at timestamptz(3);

CREATE TABLE device_registrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organisation_id uuid NOT NULL, employee_id uuid NOT NULL,
  issued_by uuid NOT NULL, code_hash text, created_at timestamptz(3) NOT NULL DEFAULT now(),
  expires_at timestamptz(3) NOT NULL, consumed_at timestamptz(3), cancelled_at timestamptz(3),
  CHECK ((code_hash IS NULL) = (consumed_at IS NOT NULL OR cancelled_at IS NOT NULL)),
  UNIQUE(organisation_id,employee_id,id),
  FOREIGN KEY(organisation_id,employee_id) REFERENCES employees(organisation_id,id),
  FOREIGN KEY(organisation_id,issued_by) REFERENCES memberships(organisation_id,id)
);
CREATE UNIQUE INDEX current_device_registration ON device_registrations(organisation_id,employee_id)
  WHERE cancelled_at IS NULL;
ALTER TABLE device_registrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE device_registrations FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON device_registrations USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org());
GRANT SELECT,INSERT,UPDATE(code_hash,cancelled_at,consumed_at) ON device_registrations TO worksure_app;

-- NULL provenance means a Phase 36 credential. Never invent historical approvals.
ALTER TABLE personal_credentials
  ADD COLUMN registration_id uuid UNIQUE,
  ADD COLUMN approved_at timestamptz(3), ADD COLUMN approved_by uuid,
  ADD COLUMN revoked_at timestamptz(3), ADD COLUMN revocation_reason text,
  ADD COLUMN last_verified_at timestamptz(3),
  ADD FOREIGN KEY(organisation_id,employee_id,registration_id) REFERENCES device_registrations(organisation_id,employee_id,id),
  ADD FOREIGN KEY(organisation_id,approved_by) REFERENCES memberships(organisation_id,id);
GRANT UPDATE(approved_at,approved_by,revoked_at,revocation_reason,last_verified_at) ON personal_credentials TO worksure_app;
-- Legacy in-flight challenges have no binding; the verifier will refuse them.
ALTER TABLE attendance_challenges ADD COLUMN binding text;
COMMIT;
