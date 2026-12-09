#!/usr/bin/env bash
# Installed by the operator, run only from the protected deployment environment.
# Coordinates the reviewed API and frontend images with one migration step.
set -euo pipefail

APP_DIR="/opt/nthawi"
ENV_FILE="/etc/nthawi/production.env"
COMPOSE_FILE="compose.production.yml"
STAGE="initializing"
TMP_ENV=""

usage() {
  echo "Usage: $0 <api-digest> <frontend-digest>" >&2
}

cleanup() {
  if [[ -n "$TMP_ENV" && -f "$TMP_ENV" ]]; then
    rm -f "$TMP_ENV"
  fi
}
trap cleanup EXIT

on_error() {
  local exit_code=$?
  trap - ERR
  echo "ERROR: Deployment failed during stage '${STAGE}' (exit ${exit_code})." >&2
  echo "Inspect service state and logs:" >&2
  echo "  docker compose --env-file ${ENV_FILE} -f ${APP_DIR}/${COMPOSE_FILE} ps" >&2
  echo "  docker compose --env-file ${ENV_FILE} -f ${APP_DIR}/${COMPOSE_FILE} logs --tail=50 api web admin caddy" >&2
  echo "Recovery: do NOT run prisma migrate reset or db push, and do not auto-reverse migrations." >&2
  echo "Redeploy the previous compatible API and frontend digests, apply a reviewed forward fix," >&2
  echo "or restore from the latest verified backup (see backend/docs/deployment.md)." >&2
  exit "$exit_code"
}
trap on_error ERR

read_env_value() {
  local file="$1" key="$2" line value="" found=0
  local kv_re='^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$'
  local dq_re='^"([^"]*)"([[:space:]]*(#.*)?)?$'
  local sq_re="^'([^']*)'([[:space:]]*(#.*)?)?$"

  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    if [[ "$line" =~ $kv_re ]]; then
      if [[ "${BASH_REMATCH[2]}" == "$key" ]]; then
        value="${BASH_REMATCH[3]}"
        value="${value#"${value%%[![:space:]]*}"}"
        if [[ "$value" =~ $dq_re ]]; then
          value="${BASH_REMATCH[1]}"
        elif [[ "$value" =~ $sq_re ]]; then
          value="${BASH_REMATCH[1]}"
        else
          value="${value%%[[:space:]]#*}"
          value="${value%"${value##*[![:space:]]}"}"
        fi
        found=1
      fi
    fi
  done < "$file"

  if (( found == 0 )); then
    return 1
  fi
  printf '%s' "$value"
}

persist_image() {
  local file="$1" key="$2" image="$3" dir
  dir=$(dirname "$file")
  umask 077
  TMP_ENV=$(mktemp "${dir}/.production.env.XXXXXX")
  chmod --reference="$file" "$TMP_ENV"
  if [[ "$(id -u)" -eq 0 ]]; then
    chown --reference="$file" "$TMP_ENV"
  fi
  awk -v key="$key" -v image="$image" '
    BEGIN {
      pattern = "^[[:space:]]*(export[[:space:]]+)?" key "[[:space:]]*="
      updated = 0
    }
    $0 ~ pattern {
      if (!updated) {
        print key "=" image
        updated = 1
      }
      next
    }
    {
      sub(/\r$/, "")
      print
    }
    END {
      if (!updated) print key "=" image
    }
  ' "$file" > "$TMP_ENV"
  mv -f "$TMP_ENV" "$file"
  TMP_ENV=""
}

verify_https_ready() {
  local target_domain="$1" path="$2"
  local max_attempts=18
  local retry_delay=5
  local attempt
  local curl_err=""

  for ((attempt = 1; attempt <= max_attempts; attempt++)); do
    if curl_err=$(curl --fail --silent --show-error --connect-timeout 5 --max-time 10 \
      "https://${target_domain}${path}" 2>&1 >/dev/null); then
      echo "HTTPS readiness verified on attempt ${attempt}/${max_attempts}: https://${target_domain}${path}"
      return 0
    fi
    if (( attempt < max_attempts )); then
      echo "Waiting for HTTPS readiness on https://${target_domain}${path} (attempt ${attempt}/${max_attempts})..."
      sleep "$retry_delay"
    fi
  done

  echo "ERROR: HTTPS readiness failed after ${max_attempts} attempts: ${curl_err}" >&2
  return 1
}

if [[ $# -ne 2 ]]; then
  usage
  exit 1
fi

api="$1"
frontend="$2"
STAGE="validating image digests"
digest_re='^ghcr\.io/[a-z0-9._-]+(/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$'
if [[ ! "$api" =~ $digest_re || ! "$frontend" =~ $digest_re ]]; then
  echo "ERROR: Expected immutable GHCR SHA256 image digest references." >&2
  usage
  exit 1
fi

STAGE="checking deployment environment"
if [[ ! -d "$APP_DIR" ]]; then
  echo "ERROR: Deployment directory ${APP_DIR} does not exist." >&2
  exit 1
fi
cd "$APP_DIR"

if [[ ! -f "$COMPOSE_FILE" ]]; then
  echo "ERROR: Missing ${APP_DIR}/${COMPOSE_FILE}." >&2
  exit 1
fi
if [[ ! -r "$ENV_FILE" || ! -w "$ENV_FILE" ]]; then
  echo "ERROR: Cannot read and update ${ENV_FILE}. Run as root or via scoped sudo -n." >&2
  exit 1
fi

domain=$(read_env_value "$ENV_FILE" DOMAIN) || {
  echo "ERROR: DOMAIN is not defined in ${ENV_FILE}." >&2
  exit 1
}
web_domain=$(read_env_value "$ENV_FILE" WEB_DOMAIN) || {
  echo "ERROR: WEB_DOMAIN is not defined in ${ENV_FILE}." >&2
  exit 1
}
admin_domain=$(read_env_value "$ENV_FILE" ADMIN_DOMAIN) || {
  echo "ERROR: ADMIN_DOMAIN is not defined in ${ENV_FILE}." >&2
  exit 1
}
admin_origin=$(read_env_value "$ENV_FILE" ADMIN_ORIGIN) || {
  echo "ERROR: ADMIN_ORIGIN is not defined in ${ENV_FILE}." >&2
  exit 1
}

domain_re='^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*(:[0-9]{1,5})?$'
for value in "$domain" "$web_domain" "$admin_domain"; do
  if [[ -z "$value" || ! "$value" =~ $domain_re ]]; then
    echo "ERROR: Invalid production hostname in ${ENV_FILE}." >&2
    exit 1
  fi
done
if [[ "$admin_origin" != "https://${admin_domain}" ]]; then
  echo "ERROR: ADMIN_ORIGIN must be the exact HTTPS origin of ADMIN_DOMAIN." >&2
  exit 1
fi

STAGE="checking verified backup configuration"
backup_env_file=$(read_env_value "$ENV_FILE" BACKUP_ENV_FILE || true)
if [[ -n "$backup_env_file" && ! -r "$backup_env_file" ]]; then
  echo "ERROR: BACKUP_ENV_FILE is configured but not readable: ${backup_env_file}" >&2
  exit 1
fi

export API_IMAGE="$api"
export FRONTEND_IMAGE="$frontend"
dc=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

STAGE="pulling api and frontend images"
"${dc[@]}" pull api web admin

STAGE="starting database"
"${dc[@]}" up -d --wait db

STAGE="running database migrations"
"${dc[@]}" run --rm migrate

STAGE="starting services"
"${dc[@]}" up -d --wait db api web admin caddy

STAGE="persisting reviewed image digests"
persist_image "$ENV_FILE" API_IMAGE "$api"
persist_image "$ENV_FILE" FRONTEND_IMAGE "$frontend"

STAGE="verifying HTTPS readiness"
verify_https_ready "$domain" "/api/v1/health/ready"
verify_https_ready "$web_domain" "/"
verify_https_ready "$admin_domain" "/"

echo "Deployed API digest: ${api}"
echo "Deployed frontend digest: ${frontend} (web and admin)"
