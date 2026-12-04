BEGIN;
ALTER TABLE sessions ADD COLUMN audience text NOT NULL DEFAULT 'ordinary'
  CHECK (audience IN ('ordinary','platform') AND (audience <> 'platform' OR mfa_verified));
-- Pre-cutover privileged cookies must sign in again on the dedicated origin.
UPDATE sessions SET revoked_at=now() WHERE mfa_verified AND revoked_at IS NULL;
CREATE OR REPLACE FUNCTION ws_admin_directory(sid uuid) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE
SET search_path=pg_catalog,public AS $$
 SELECT o.id FROM public.organisations o WHERE EXISTS (
   SELECT FROM public.sessions s JOIN public.platform_admins p ON p.user_id=s.user_id JOIN public.users u ON u.id=s.user_id
   WHERE s.id=sid AND s.audience='platform' AND s.mfa_verified AND s.revoked_at IS NULL
     AND s.expires_at>now() AND p.status='ACTIVE' AND u.status='ACTIVE')
$$;
CREATE TABLE platform_auth_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid REFERENCES users(id),
  action text NOT NULL, created_at timestamptz(3) NOT NULL DEFAULT now()
);
GRANT INSERT ON platform_auth_audit TO worksure_app;

ALTER TABLE organisations ADD COLUMN attendance_security text NOT NULL DEFAULT 'optional'
  CHECK (attendance_security IN ('optional','required','required_non_backup'));
CREATE TABLE personal_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organisation_id uuid NOT NULL, employee_id uuid NOT NULL,
  credential_id text UNIQUE NOT NULL, public_key bytea NOT NULL, counter bigint NOT NULL CHECK(counter>=0),
  backup_eligible boolean NOT NULL, backed_up boolean NOT NULL CHECK(NOT backed_up OR backup_eligible),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','revoked')),
  created_at timestamptz(3) NOT NULL DEFAULT now(),
  UNIQUE(organisation_id,employee_id,id), FOREIGN KEY(organisation_id,employee_id) REFERENCES employees(organisation_id,id)
);
CREATE UNIQUE INDEX one_approved_personal_key ON personal_credentials(organisation_id,employee_id) WHERE status='approved';
CREATE TABLE attendance_challenges (
  organisation_id uuid NOT NULL, employee_id uuid NOT NULL, action text NOT NULL CHECK(action IN ('REGISTER','CHECK_IN','CHECK_OUT')),
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, client_request_id uuid,
  challenge text NOT NULL, expires_at timestamptz(3) NOT NULL,
  PRIMARY KEY(organisation_id,employee_id,action), CHECK ((action='REGISTER')=(client_request_id IS NULL)),
  FOREIGN KEY(organisation_id,employee_id) REFERENCES employees(organisation_id,id)
);
ALTER TABLE attendance_attempts ADD COLUMN personal_credential_id uuid,
  ADD FOREIGN KEY (organisation_id,employee_id,personal_credential_id) REFERENCES personal_credentials(organisation_id,employee_id,id);
ALTER TABLE personal_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON personal_credentials USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org());
GRANT SELECT,INSERT,UPDATE(status,counter,backed_up) ON personal_credentials TO worksure_app;
ALTER TABLE attendance_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE attendance_challenges FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON attendance_challenges USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org());
GRANT SELECT,INSERT,UPDATE,DELETE ON attendance_challenges TO worksure_app;
COMMIT;
