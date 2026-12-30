BEGIN;
-- Preserve existing employers' supervised enrolment settings.
ALTER TABLE organisations ADD COLUMN registration_mode text NOT NULL DEFAULT 'supervised'
  CHECK (registration_mode IN ('automatic','supervised'));
ALTER TABLE organisations ALTER COLUMN registration_mode SET DEFAULT 'automatic';
ALTER TABLE device_registrations ADD COLUMN automatic boolean NOT NULL DEFAULT false;

-- At most one outstanding check-in per employee. The binding contains no raw PIN or QR.
CREATE TABLE check_in_starts (
  organisation_id uuid NOT NULL, employee_id uuid NOT NULL, session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  request_id uuid NOT NULL, binding text NOT NULL, started_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organisation_id,employee_id),
  FOREIGN KEY (organisation_id,employee_id) REFERENCES employees(organisation_id,id)
);
ALTER TABLE check_in_starts ENABLE ROW LEVEL SECURITY;
ALTER TABLE check_in_starts FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON check_in_starts USING(organisation_id=ws_org()) WITH CHECK(organisation_id=ws_org());
GRANT SELECT,INSERT,UPDATE,DELETE ON check_in_starts TO worksure_app;
ALTER TABLE attendance_attempts ADD COLUMN check_in_started_at timestamptz(3);
COMMIT;
