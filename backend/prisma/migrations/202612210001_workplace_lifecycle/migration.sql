-- Retain referenced workplaces for historical reports. Existing hashed PINs stay valid.
ALTER TABLE workplaces ADD COLUMN deleted_at timestamptz(3),
  ADD CONSTRAINT deleted_workplace_inactive CHECK (deleted_at IS NULL OR status = 'inactive');
ALTER TABLE workplace_credentials ADD COLUMN pin_ciphertext text;
