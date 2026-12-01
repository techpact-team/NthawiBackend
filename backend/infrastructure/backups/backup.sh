#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${PGHOST:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD_FILE:?}"
dump=$(mktemp)
trap 'rm -f "$dump"' EXIT
pg_dump --role="${BACKUP_DB_ROLE:-nthawi_backup}" --format=custom --file="$dump"
pg_restore --list "$dump" >/dev/null
host=${RESTIC_HOST:-nthawi-db}
restic backup --host "$host" --tag postgres --stdin --stdin-filename "${RESTIC_DUMP_NAME:-nthawi.dump}" <"$dump"
restic check --read-data-subset=5%
restic forget --host "$host" --tag postgres --keep-daily 14 --keep-weekly 8 --prune
