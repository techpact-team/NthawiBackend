BEGIN;
-- Generates a distinct public reference for each existing row as well as future
-- registrations. No changes to the WebAuthn identifiers, keys or lifecycle.
ALTER TABLE personal_credentials ADD COLUMN attendance_device_id text NOT NULL
  DEFAULT ('NTW-' || upper(gen_random_uuid()::text));
CREATE UNIQUE INDEX personal_credentials_attendance_device_id_key
  ON personal_credentials(attendance_device_id);

CREATE FUNCTION keep_attendance_device_id() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.attendance_device_id IS DISTINCT FROM OLD.attendance_device_id THEN
    RAISE EXCEPTION 'Attendance device references are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_attendance_device_id BEFORE UPDATE OF attendance_device_id ON personal_credentials
  FOR EACH ROW EXECUTE FUNCTION keep_attendance_device_id();
COMMIT;
