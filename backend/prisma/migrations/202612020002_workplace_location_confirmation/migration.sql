BEGIN;
-- Existing rows have no reliable acquisition or confirmation evidence.
ALTER TABLE workplaces
  ADD COLUMN location_source text,
  ADD COLUMN location_accuracy_metres double precision,
  ADD COLUMN location_captured_at timestamptz(3),
  ADD COLUMN location_confirmed_at timestamptz(3),
  ADD COLUMN location_confirmed_by uuid,
  ADD FOREIGN KEY (organisation_id, location_confirmed_by)
    REFERENCES memberships (organisation_id, user_id) ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT workplace_location_confirmation CHECK (
    CASE WHEN location_source IS NULL THEN
      num_nonnulls(location_accuracy_metres, location_captured_at, location_confirmed_at, location_confirmed_by) = 0
    ELSE
      (latitude <> 0 OR longitude <> 0) AND location_confirmed_at IS NOT NULL AND location_confirmed_by IS NOT NULL AND
      CASE location_source
        WHEN 'MANUAL_MAP' THEN location_accuracy_metres IS NULL AND location_captured_at IS NULL
        WHEN 'DEVICE_GEOLOCATION' THEN location_captured_at IS NOT NULL AND location_accuracy_metres IS NOT NULL
          AND location_accuracy_metres BETWEEN 0 AND max_accuracy_metres
        ELSE false
      END
    END
  );
COMMIT;
