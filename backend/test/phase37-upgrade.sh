#!/usr/bin/env bash
# Exercise historical schemas and Phase 41 upgrades in a disposable database.
# Run from the repository root with the usual backend integration-test environment.
# Usage: bash backend/test/phase37-upgrade.sh <isolated-postgis-test-container>

set -euo pipefail

container=${1:?test container required}
base=$(docker exec "$container" printenv POSTGRES_DB)

[[ $base == *_test ]]

database="phase37_upgrade_${RANDOM}_${RANDOM}_test"

psql_test() {
  docker exec -i "$container" psql \
    -Xq -v ON_ERROR_STOP=1 \
    -U "$1" \
    -d "$database"
}

# Create an isolated upgrade database.
docker exec "$container" createdb -U postgres "$database"

trap 'docker exec "$container" dropdb -U postgres "$database"' EXIT

psql_test postgres <<SQL
CREATE EXTENSION postgis;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO nthawi_migrate;
GRANT CREATE ON DATABASE "$database" TO nthawi_migrate;
SQL

# Apply migrations in chronological order.
for sql in backend/prisma/migrations/*/migration.sql; do
  version=$(basename "$(dirname "$sql")")

  if [[ $version == 202612040002_supervised_registration ]]; then

    # Seed historical records before supervised registration.
    psql_test nthawi_app <<'SQL'
BEGIN;

SELECT set_config(
  'app.organisation_id',
  '11111111-1111-4111-8111-111111111111',
  true
);

INSERT INTO organisations(id,name,slug,contact_email)
VALUES(
  ws_org(),
  'Upgrade fixture',
  'phase36',
  'test@example.invalid'
);

INSERT INTO employees(
  id,
  organisation_id,
  employee_number,
  full_name,
  email,
  job_title
)
VALUES(
  '22222222-2222-4222-8222-222222222222',
  ws_org(),
  'EMP-0042',
  'Test',
  'employee@example.invalid',
  'Staff'
);

INSERT INTO personal_credentials(
  organisation_id,
  employee_id,
  credential_id,
  public_key,
  counter,
  backup_eligible,
  backed_up,
  status
)
VALUES(
  ws_org(),
  '22222222-2222-4222-8222-222222222222',
  'legacy-key',
  '\xCAFE',
  42,
  true,
  true,
  'approved'
);

COMMIT;
SQL
  fi

  if [[ $version == 202612100001_phase43_employee_reliability ]]; then

    # Seed a permanently removed employee (Phase 41 shape) before Phase 43.
    psql_test nthawi_app <<'SQL'
BEGIN;
SELECT set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', true);
INSERT INTO employees(id, organisation_id, employee_number, full_name, email, job_title, status, removed_at)
VALUES('44444444-4444-4444-8444-444444444444', ws_org(), 'EMP-0007', 'Removed employee', NULL, 'Staff', 'removed', now());
COMMIT;
SQL
  fi

  if [[ $version == 202612050001_attendance_device_reference ]]; then

    # Preserve the historical application and Prisma schema.
    # The current Phase 41 client expects columns that do not
    # exist in the historical v0.2.0 database.

    test_url=$(node -e '
      const u = new URL(process.env.DATABASE_URL);
      u.pathname = process.argv[1];
      console.log(u.href);
    ' "$database")

    (
      set -euo pipefail

      legacy_sha="084eb9c72120332d050f441205748ec7d684dccc"

      echo "Preparing historical v0.2.1 source..."

      if ! git cat-file -e "$legacy_sha^{commit}" 2>/dev/null; then
        git fetch --no-tags origin "$legacy_sha"
      fi

      legacy_dir=$(mktemp -d)

      trap 'git worktree remove --force "$legacy_dir" 2>/dev/null || rmdir "$legacy_dir" 2>/dev/null || true' EXIT

      git worktree add --detach "$legacy_dir" "$legacy_sha"

      # Confirm that the historical migration matches the current one.
      cmp "$sql" "$legacy_dir/$sql"

      echo "Installing historical locked dependencies..."

      pnpm --dir "$legacy_dir" install --frozen-lockfile

      echo "Running historical credential upgrade verification..."

      DATABASE_URL="$test_url" \
        UPGRADE_TEST_CONTAINER="$container" \
        pnpm --dir "$legacy_dir/backend" exec jest \
          --runInBand \
          --testRegex='phase38-upgrade\.ts$'

      echo "Historical credential upgrade passed."
    )

  else

    echo "Applying migration: $version"

    psql_test nthawi_migrate < "$sql"

  fi
done

# Verify historical records, Phase 41 backfill and tenant isolation.
psql_test nthawi_app <<'SQL'
BEGIN;

SELECT set_config(
  'app.organisation_id',
  '11111111-1111-4111-8111-111111111111',
  true
);

-- Verify that historical attendance policies and credentials survive.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM organisations
    WHERE attendance_security = 'optional'
  ) OR NOT EXISTS (
    SELECT FROM personal_credentials
    WHERE credential_id = 'legacy-key'
      AND status = 'approved'
      AND counter = 42
      AND public_key = '\xCAFE'
      AND backed_up
      AND backup_eligible
      AND approved_by IS NULL
      AND registration_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Legacy policy or credential changed';
  END IF;
END $$;

-- Verify Phase 41 employee sequence backfill.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM employees
    WHERE id = '22222222-2222-4222-8222-222222222222'
      AND employee_number = 'EMP-0042'
  ) THEN
    RAISE EXCEPTION 'Historical employee identifier changed';
  END IF;

  IF NOT EXISTS (
    SELECT FROM organisations
    WHERE id = ws_org()
      AND next_employee_number = 43
  ) THEN
    RAISE EXCEPTION 'Phase 41 employee sequence backfill failed';
  END IF;
END $$;

-- Verify Phase 43: existing employees are unchanged and creation-request
-- idempotency is enforced by the database.
DO $$
BEGIN
  IF (
    SELECT count(*) FROM employees
    WHERE id IN ('22222222-2222-4222-8222-222222222222', '44444444-4444-4444-8444-444444444444')
      AND create_request_id IS NULL AND create_request_fingerprint IS NULL
  ) <> 2 OR NOT EXISTS (
    SELECT FROM employees
    WHERE id = '44444444-4444-4444-8444-444444444444' AND status = 'removed' AND email IS NULL AND employee_number = 'EMP-0007'
  ) THEN
    RAISE EXCEPTION 'Phase 43 changed existing employee records';
  END IF;

  INSERT INTO employees(organisation_id, employee_number, full_name, email, job_title, create_request_id, create_request_fingerprint)
  VALUES(ws_org(), 'P43-1', 'Retry', 'retry-1@example.invalid', 'Staff', '55555555-5555-4555-8555-555555555555', 'fingerprint');

  BEGIN
    INSERT INTO employees(organisation_id, employee_number, full_name, email, job_title, create_request_id, create_request_fingerprint)
    VALUES(ws_org(), 'P43-2', 'Retry', 'retry-2@example.invalid', 'Staff', '55555555-5555-4555-8555-555555555555', 'fingerprint');
    RAISE EXCEPTION 'Duplicate creation request accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    INSERT INTO employees(organisation_id, employee_number, full_name, email, job_title, create_request_id)
    VALUES(ws_org(), 'P43-3', 'Retry', 'retry-3@example.invalid', 'Staff', '66666666-6666-4666-8666-666666666666');
    RAISE EXCEPTION 'Creation request without fingerprint accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

-- Verify forced row-level security remains enabled.
DO $$
BEGIN
  IF (
    SELECT count(*)
    FROM pg_class
    WHERE oid IN (
      'public.organisations'::regclass,
      'public.employees'::regclass
    )
      AND relrowsecurity
      AND relforcerowsecurity
  ) <> 2 THEN
    RAISE EXCEPTION 'Forced row-level security is not enabled';
  END IF;
END $$;

-- Verify new organisation defaults and tenant isolation.
SELECT set_config(
  'app.organisation_id',
  '33333333-3333-4333-8333-333333333333',
  true
);

INSERT INTO organisations(id,name,slug,contact_email)
VALUES(
  ws_org(),
  'New tenant',
  'phase37',
  'test@example.invalid'
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM organisations
    WHERE attendance_security = 'required'
      AND next_employee_number = 1
  ) OR EXISTS (
    SELECT FROM personal_credentials
  ) OR EXISTS (
    SELECT FROM employees
  ) THEN
    RAISE EXCEPTION 'New default or tenant isolation failed';
  END IF;
END $$;

ROLLBACK;
SQL

echo 'Phase 36 upgrade compatibility verified.'
echo 'v0.2.0 credential upgrade compatibility verified.'
echo 'Phase 41 employee sequence backfill verified.'
echo 'Phase 43 creation-request constraints and existing employees verified.'
echo 'Forced row-level security and tenant isolation verified.'
echo 'All historical database upgrade checks passed.'
