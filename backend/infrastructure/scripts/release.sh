#!/usr/bin/env bash
# Installed by the operator, run only from the protected deployment environment.
set -euo pipefail
cd /opt/nthawi
api=${1:?reviewed API digest}
[[ "$api" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[a-f0-9]{64}$ ]]
export API_IMAGE="$api"
dc=(docker compose --env-file /etc/nthawi/production.env -f compose.production.yml)
"${dc[@]}" pull api
"${dc[@]}" run --rm migrate
"${dc[@]}" up -d --wait db api caddy
curl --fail --silent --show-error "https://${DOMAIN:?}/api/v1/health/ready"
