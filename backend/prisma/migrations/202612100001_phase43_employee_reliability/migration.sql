-- Additive: keep existing tenant RLS, employee numbers and records intact.
BEGIN;
ALTER TABLE employees ADD COLUMN create_request_id UUID,
  ADD COLUMN create_request_fingerprint TEXT;
CREATE UNIQUE INDEX employees_creation_request_key ON employees(organisation_id, create_request_id);
ALTER TABLE employees ADD CONSTRAINT employees_creation_request_check CHECK (
  (create_request_id IS NULL AND create_request_fingerprint IS NULL)
  OR (create_request_id IS NOT NULL AND (
    (status = 'removed' AND create_request_fingerprint IS NULL)
    OR (status <> 'removed' AND create_request_fingerprint IS NOT NULL)
  ))
);
COMMIT;
