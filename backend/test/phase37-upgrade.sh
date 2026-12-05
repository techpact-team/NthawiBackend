#!/usr/bin/env bash
# Exercise the Phase 36 and v0.2.0 schemas and data in a fresh disposable database.
# Run from the repository root with the usual backend integration-test environment.
# Usage: bash backend/test/phase37-upgrade.sh <isolated-postgis-test-container>
set -euo pipefail
container=${1:?test container required}
base=$(docker exec "$container" printenv POSTGRES_DB)
[[ $base == *_test ]]
database="phase37_upgrade_${RANDOM}_${RANDOM}_test"
psql_test() { docker exec -i "$container" psql -Xq -v ON_ERROR_STOP=1 -U "$1" -d "$database"; }
docker exec "$container" createdb -U postgres "$database"
trap 'docker exec "$container" dropdb -U postgres "$database"' EXIT
psql_test postgres <<SQL
CREATE EXTENSION postgis;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO nthawi_migrate;
GRANT CREATE ON DATABASE "$database" TO nthawi_migrate;
SQL
for sql in backend/prisma/migrations/*/migration.sql; do
  version=$(basename "$(dirname "$sql")")
  if [[ $version == 202612040002_supervised_registration ]]; then
    psql_test nthawi_app <<'SQL'
BEGIN;
SELECT set_config('app.organisation_id','11111111-1111-4111-8111-111111111111',true);
INSERT INTO organisations(id,name,slug,contact_email)
VALUES(ws_org(),'Upgrade fixture','phase36','test@example.invalid');
INSERT INTO employees(id,organisation_id,employee_number,full_name,email,job_title)
VALUES('22222222-2222-4222-8222-222222222222',ws_org(),'1','Test','employee@example.invalid','Staff');
INSERT INTO personal_credentials(organisation_id,employee_id,credential_id,public_key,counter,backup_eligible,backed_up,status)
VALUES(ws_org(),'22222222-2222-4222-8222-222222222222','legacy-key','\xCAFE',42,true,true,'approved');
COMMIT;
SQL
  fi
  if [[ $version == 202612050001_attendance_device_reference ]]; then
    # Keep the application connection on this disposable database during the
    # v0.2.0 seed -> migration -> signed checkout (one in-memory private key).
    test_url=$(node -e 'const u=new URL(process.env.DATABASE_URL);u.pathname=process.argv[1];console.log(u.href)' "$database")
    DATABASE_URL="$test_url" UPGRADE_TEST_CONTAINER="$container" pnpm --dir backend exec jest \
      --runInBand --testRegex='phase38-upgrade\.ts$'
  else
    psql_test nthawi_migrate < "$sql"
  fi
done
psql_test nthawi_app <<'SQL'
BEGIN;
SELECT set_config('app.organisation_id','11111111-1111-4111-8111-111111111111',true);
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM organisations WHERE attendance_security='optional') OR
     NOT EXISTS (SELECT FROM personal_credentials WHERE credential_id='legacy-key' AND status='approved'
       AND counter=42 AND public_key='\xCAFE' AND backed_up AND backup_eligible AND approved_by IS NULL AND registration_id IS NULL)
  THEN RAISE EXCEPTION 'Legacy policy or credential changed'; END IF;
END $$;
SELECT set_config('app.organisation_id','33333333-3333-4333-8333-333333333333',true);
INSERT INTO organisations(id,name,slug,contact_email) VALUES(ws_org(),'New tenant','phase37','test@example.invalid');
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM organisations WHERE attendance_security='required') OR EXISTS (SELECT FROM personal_credentials)
  THEN RAISE EXCEPTION 'New default or tenant isolation failed'; END IF;
END $$;
ROLLBACK;
SQL
echo 'Phase 36 and v0.2.0 upgrade compatibility verified.'
