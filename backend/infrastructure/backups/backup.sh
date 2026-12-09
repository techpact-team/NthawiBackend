#!/usr/bin/env bash
set -euo pipefail
umask 077

: "${PGHOST:?}" "${PGDATABASE:?}" "${PGUSER:?}" "${PGPASSWORD:?}" "${RESTIC_REPOSITORY:?}" "${RESTIC_PASSWORD_FILE:?}"

if [[ ! -f "$RESTIC_PASSWORD_FILE" || ! -r "$RESTIC_PASSWORD_FILE" || ! -s "$RESTIC_PASSWORD_FILE" ]]; then
  echo "ERROR: Restic password file '$RESTIC_PASSWORD_FILE' must exist as a non-empty file readable by $(id -un) (uid=$(id -u), gid=$(id -g))." >&2
  exit 1
fi

dump=$(mktemp)
temp_cache=""
cleanup() {
  rm -f "$dump"
  if [[ -n "$temp_cache" ]]; then
    rm -rf "$temp_cache"
  fi
}
trap cleanup EXIT

if [[ -z "${RESTIC_CACHE_DIR:-}" ]]; then
  temp_cache=$(mktemp -d)
  export RESTIC_CACHE_DIR="$temp_cache"
fi

pg_dump --no-password --role="${BACKUP_DB_ROLE:-nthawi_backup}" --format=custom --file="$dump"
pg_restore --list "$dump" >/dev/null

host=${RESTIC_HOST:-nthawi-db}
restic backup --host "$host" --tag postgres --stdin --stdin-filename "${RESTIC_DUMP_NAME:-nthawi.dump}" <"$dump"
restic check --read-data-subset=5%
restic forget --host "$host" --tag postgres --keep-daily 14 --keep-weekly 8 --prune
