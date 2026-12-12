# Pilot release and recovery

**Release gates:** complete the live browser/device journey, inspect dependency advisories, test the exact release images and migrations against a restored copy, enroll admin MFA, test SMTP, and independently restore an encrypted off-site backup. See [implementation-progress.md](implementation-progress.md) for the verification actually performed. A single Ubuntu VPS is not highly available. Start sizing at 2 vCPU, 4 GB RAM, and 60–80 GB SSD; measure rather than promising capacity.

## First-time VPS deployment

1. Provision a supported Ubuntu LTS host with automatic security updates, NTP, SSH key authentication, and a restricted `deploy` account (not in the `docker` group).
2. Configure UFW to allow only `80/tcp`, `443/tcp`, and `22/tcp` restricted to operator IP addresses. Do not publish Docker daemon, PostgreSQL (`5432`), API (`3001`), Mailpit, or backup ports. Audit Docker's iptables rules separately from UFW.
3. Install Docker Engine and the Docker Compose v2 plugin (`docker compose version`).
4. For a future production cutover, point the API hostname (for example `api.nthawi.tech`) to the VPS only after the frontend/API release is approved. If proxying through Cloudflare, enable **Full (strict)** SSL/TLS so Caddy obtains and presents a valid origin certificate. This backend phase does not create DNS records or activate `admin.nthawi.tech`.
5. Copy `backend/compose.production.yml` to `/opt/nthawi/compose.production.yml` and `backend/infrastructure/` to `/opt/nthawi/infrastructure/`, owned by `root:root`:
   - Directories `0755`, configuration files (`compose.production.yml`, `Caddyfile`, `api.Dockerfile`, `backups/Dockerfile`) `0644`.
   - Executable scripts (`infrastructure/docker/20-roles.sh`, `infrastructure/backups/backup.sh`, `infrastructure/scripts/release.sh`) `0755` (or `0750` on `release.sh`).
   - Never place a `.env` file in `/opt/nthawi/` and never use `backend/compose.yml` in production.
6. Authenticate root on the VPS to GHCR with a read-only `read:packages` token (`docker login ghcr.io`) so `release.sh` can pull reviewed private API images.
7. Create root-owned `/etc/nthawi/production.env` (see [Production environment permissions](#production-environment-permissions)) with:
   - `DOMAIN` (bare API hostname without scheme or path, e.g. `api.nthawi.tech`)
   - `APP_ORIGIN` (ordinary frontend HTTPS origin, e.g. `https://nthawi.tech`)
   - `ADMIN_ORIGIN` (exact separate administrator frontend HTTPS origin, e.g. `https://admin.nthawi.tech`; leave empty to keep all platform authentication and administration routes disabled)
   - `POSTGRES_DB=nthawi`
   - Independent URL-safe passwords for `POSTGRES_PASSWORD`, `MIGRATION_DB_PASSWORD`, and `APP_DB_PASSWORD`
   - `CREDENTIAL_KEY` (32 random bytes, base64-encoded: `openssl rand -base64 32`)
   - `SMTP_URL` and `MAIL_FROM` (see [SMTP configuration](#smtp-configuration))
   - Optional proxy/network settings (`PROXY_SUBNET=172.30.0.0/24`, `CADDY_PROXY_IP=172.30.0.2`, `TRUSTED_PROXY_IPS=172.30.0.2`). Choose an unused Docker subnet; keep the Caddy address inside it and set the trusted list to that exact address. The API trusts only the immediate Caddy peer, and the database stays off the proxy network. Do not configure a whole subnet or trust arbitrary `X-Forwarded-For` values.
   - Optional monitoring and object storage settings (`SENTRY_DSN`, `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_ENDPOINT`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `LOCATION_RETENTION_DAYS`)
   - Optional `EMPLOYEE_LIMIT_ENFORCED`. Leave it unset during the free pilot (see [Free pilot employee limits](#free-pilot-employee-limits)).
8. Run the first deployment with a reviewed immutable GHCR `@sha256:` API digest (see [Immutable image deployment](#immutable-image-deployment)). Ordinary API deployment proceeds before off-site backup credentials (`/etc/nthawi/backup.env` and `/etc/nthawi/restic-password`) are provisioned because the `backup` profile is not started.
9. Note that `infrastructure/docker/20-roles.sh` runs **only** when the `db` Docker volume is created empty. Once the database and API are healthy, verify the admin user's email and enroll platform admin MFA on the operator host using `node dist/modules/auth/provision-admin.js` with an externally enrolled Base32 TOTP secret.

The production Compose file puts PostgreSQL on the data network and gives Caddy a fixed address on the API proxy network. The Caddy peer address, subnet, and `TRUSTED_PROXY_IPS` must remain aligned across restarts. If the configured subnet overlaps a host, VPN, or Docker route, select another unused subnet and update all three values before bringing the stack up. Keep the Vercel proxy's forwarding behavior in mind: Nest trusts only headers received over the Caddy-to-API hop; an absent or untrusted `X-Forwarded-For` chain falls back to the direct peer for `@Ip()` rate limits. The exact `APP_ORIGIN`/`ADMIN_ORIGIN` allowlists and `X-Nthawi-Request: 1` write checks remain in force.

## Dedicated platform administrator origin

The target browser domains are `https://nthawi.tech` for ordinary users, `https://admin.nthawi.tech` for platform administrators, and `https://api.nthawi.tech` for the API. Keep `ws_session` and `ws_admin_session` host-only, separate cookies; do not set a cookie `Domain` shared across subdomains. `ws_admin_session` is additionally scoped to `/api/v1/platform`, `HttpOnly`, `SameSite=Strict`, `Secure` in production and expires after 12 hours. The administrator frontend calls the API host with credentials and its exact `Origin`; `ADMIN_ORIGIN` must match that full origin, including scheme and port if non-default.

The shipped backend Caddyfile serves only the API hostname: it reverse-proxies `/api/v1/*` to `api:3001` and returns 404 for other API-host paths. The administrator UI is a separate frontend deployment and must be routed by its own hosting/edge configuration. If one shared Caddy edge serves all three sites, the host routes should be explicit, for example:

```caddyfile
api.nthawi.tech {
    handle /api/v1/* {
        reverse_proxy api:3001
    }
    handle {
        respond 404
    }
}

nthawi.tech {
    reverse_proxy ordinary_frontend:3000
}

admin.nthawi.tech {
    reverse_proxy admin_frontend:3000
}
```

`ordinary_frontend` and `admin_frontend` are placeholders for independently reviewed frontend services; they are not in this backend Compose file. If the frontends use managed hosting, configure the equivalent host routes there and proxy their API calls to `https://api.nthawi.tech/api/v1`. Do not route an unimplemented admin hostname to the API as if the API served the admin UI.

Platform authentication requires a provisioned active Super Admin account, password, and an unused TOTP code. Ordinary `/auth/login` always creates an ordinary-audience session, even when the user is also a platform administrator. Platform APIs independently require a platform-audience MFA session, the `ws_admin_session` cookie, and the configured admin origin. Host, `X-Forwarded-Host`, and `X-Forwarded-For` values never establish administrative access. `ADMIN_ORIGIN` left empty disables platform login and platform routes; set it only when the dedicated frontend is ready for a coordinated release. The additive migration revokes pre-cutover MFA sessions, so administrators must authenticate through the dedicated portal after migration.

## Production environment permissions

Keep all production secrets under `/etc/nthawi` and keep `/opt/nthawi` non-writable by non-root accounts:

```sh
sudo install -d -o root -g root -m 0700 /etc/nthawi
sudo install -o root -g root -m 0600 /dev/null /etc/nthawi/production.env
```

Never add the `deploy` user to the `docker` group and never grant unrestricted `NOPASSWD: ALL` sudo. Instead:

1. Create a GitHub `production` environment under **Settings → Environments** with required reviewers and these **environment secrets**:
   - `DEPLOY_HOST`: SSH destination in `deploy@hostname` format.
   - `DEPLOY_KEY`: private SSH key for the restricted `deploy` account.
   - `DEPLOY_KNOWN_HOSTS`: verified `known_hosts` entry for the VPS host key.
2. On the VPS, grant `deploy` permission **only** to invoke `release.sh` with a GHCR image reference via `/etc/sudoers.d/nthawi-deploy` (mode `0440`, checked with `visudo -c`):

```sudoers
Defaults!/opt/nthawi/infrastructure/scripts/release.sh env_reset
deploy ALL=(root) NOPASSWD: /opt/nthawi/infrastructure/scripts/release.sh ghcr.io/*
```

Because `/opt/nthawi` and `/etc/nthawi` are root-owned and `release.sh` enforces a single validated `ghcr.io/<owner>/<repo>-api@sha256:<64-hex>` argument without evaluating `/etc/nthawi/production.env` as shell code, `deploy` cannot read secrets, modify `release.sh`, or run arbitrary root commands.

## Immutable image deployment

Only immutable SHA256 digest references are accepted by `.github/workflows/deploy.yml` and `/opt/nthawi/infrastructure/scripts/release.sh`; mutable tags (`:latest`, `:v0.1.1`) are rejected. Protect Git tags and deployment branches so only CI-verified releases are published to GHCR.

Obtain the exact digest for a published tag (`v0.1.1`) from GitHub Packages or:

```sh
docker buildx imagetools inspect ghcr.io/<owner>/<repo>-api:v0.1.1
```

Trigger the **Deploy reviewed API image** (`deploy.yml`) workflow with `ghcr.io/<owner>/<repo>-api@sha256:<64-hex-digest>`, or run as root / via scoped sudo on the VPS:

```sh
sudo -n /opt/nthawi/infrastructure/scripts/release.sh "ghcr.io/<owner>/<repo>-api@sha256:<64-hex-digest>"
```

`release.sh` executes the following sequence without printing secrets or sourcing `/etc/nthawi/production.env`:

1. Validates the single argument against `^ghcr\.io/[a-z0-9._-]+(/[a-z0-9._-]+)+@sha256:[a-f0-9]{64}$`.
2. Safely parses `DOMAIN` from `/etc/nthawi/production.env` and validates it as a bare hostname.
3. Pulls the immutable `api` image digest.
4. Ensures `db` is running and healthy (`pg_isready`).
5. Runs `docker compose ... run --rm migrate` (`node scripts/migrate.cjs` → `prisma migrate deploy`) **before** replacing the running `api` container.
6. Runs `docker compose ... up -d --wait db api caddy`, waiting for PostgreSQL and `api` (`/api/v1/health/ready`) health checks.
7. Atomically persists `API_IMAGE=<digest>` in `/etc/nthawi/production.env` (preserving root ownership and `0600` permissions) so subsequent `docker compose --env-file /etc/nthawi/production.env -f compose.production.yml` operations (including daily backups, `ps`, and restarts) stay aligned with the live deployment.
8. Polls `https://<DOMAIN>/api/v1/health/ready` with bounded retries (18 attempts, 5 s interval) to accommodate initial Caddy ACME TLS certificate issuance.

### Existing installations

Before the first release under the new name, keep the existing secrets and select the same Compose project and database. In `/etc/nthawi/production.env`, set `COMPOSE_PROJECT_NAME` to the original project (previous defaults: `worksure` in production, `worksure-dev` locally), `POSTGRES_DB` to the existing database name, `APP_DB_USER=worksure_app`, and `MIGRATION_DB_USER=worksure_migrate`. This reuses the original volumes, roles, and migration history. For a locally run API, keep its existing database URLs. Fresh installs use `nthawi_app` and `nthawi_migrate`; their privileges include the roles referenced by the original migrations.

On the server, install the new configuration under `/opt/nthawi` and move the protected environment and backup secrets to `/etc/nthawi`.

## Free pilot employee limits

During the free pilot, the API does not apply the plan's employee limit. Owners can create and reactivate employees beyond the plan's `maxEmployees`, and `GET /api/v1/organisations/{org}/subscription` returns `employeeLimitEnforced: false`, so the frontend hides allowance and upgrade prompts. This is the default whenever `EMPLOYEE_LIMIT_ENFORCED` is unset, empty or `false`. Because the server runs its own copy of `compose.production.yml`, the image default is what applies until that copy is updated.

To resume commercial enforcement:

1. Copy the current `backend/compose.production.yml` to `/opt/nthawi/compose.production.yml`. It passes `EMPLOYEE_LIMIT_ENFORCED` to the API; older copies do not.
2. Add `EMPLOYEE_LIMIT_ENFORCED=true` to `/etc/nthawi/production.env`.
3. Recreate the API container, for example by redeploying the current reviewed digests with `release.sh`, and confirm that the subscription endpoint reports `employeeLimitEnforced: true`.

Only `true` and `false` are accepted. Any other value stops the API at startup. Resuming enforcement keeps every existing employee. An organisation above its plan's limit cannot create or reactivate employees, and receives 409 `EMPLOYEE_LIMIT_REACHED`, until it drops below the limit or moves to a larger plan. In both modes, platform plan changes and payment confirmations refuse a plan smaller than the current headcount. Workplace limits are unaffected (the seeded plans set none). In `/etc/nthawi/backup.env`, set `BACKUP_DB_ROLE=worksure_backup`, `RESTIC_HOST=worksure-db`, and `RESTIC_DUMP_NAME=worksure.dump` to continue the original backup series. When cutting over from the bundled web service, route the frontend hostname to its new host and set `APP_ORIGIN` accordingly. To keep existing browser sessions, retain the browser-visible API hostname or same-origin proxy.

## Administrator MFA rotation

Record the change and verify the administrator's identity through the operator's recovery channel. Enrol a newly generated random Base32 secret in the administrator's authenticator. Supply the uppercase unpadded secret (32–64 characters) as `ADMIN_TOTP_SECRET` through the operator secret manager. Supply the verified account's `ADMIN_EMAIL`, the existing `CREDENTIAL_KEY`, and the migration-role `MIGRATION_DATABASE_URL` to the same one-off process. Keep secret values out of command arguments, shell history, CI output and the long-running API container.

Run `ADMIN_MFA_ACTION=rotate node dist/modules/auth/provision-admin.js` in the reviewed backend image with those variables and operator database connectivity. Rotation requires an existing active administrator. It locks the same user row as login, replaces the encrypted factor, resets the counter for the new factor and revokes every session for that user in one transaction. A failed operation rolls back. Omit the action for first-time provisioning. The runtime database role has no permission to replace an MFA secret.

Check that the old session receives HTTP 401 and the administrator can sign in with a code from the new authenticator. Record the operator, account, time and result in the change log. Retire the superseded secret and discard the one-off process environment.

## Proxying and authentication rate limits

The production Compose file assigns Caddy the fixed address configured by `CADDY_PROXY_IP` on a dedicated proxy network and sets `TRUSTED_PROXY_IPS` to that address. PostgreSQL and migration services stay on the data network. Express trusts one forwarding hop only when its socket peer exactly matches that address; CIDR ranges and other forwarded hops are not trusted. Keep the Caddy address reserved across container replacement. If the default subnet overlaps another host, VPN, or Docker route, change `PROXY_SUBNET`, `CADDY_PROXY_IP`, and `TRUSTED_PROXY_IPS` together. The shipped stack publishes only Caddy's HTTP/S ports.

Express accepts one forwarding hop from Caddy. The Caddyfile uses Caddy's standard forwarding behavior, which identifies the peer connected to Caddy. When Vercel or a CDN connects to Caddy, requests may share that proxy's egress-IP bucket; do not assume the browser's IP is available unless the upstream chain is explicitly configured and verified. Email-based login and recovery limits also apply. Keep the browser's exact origin in `APP_ORIGIN`, retain `Origin` and `X-Nthawi-Request: 1` on writes, and forward `Cookie` and each `Set-Cookie` header through the same-origin frontend proxy.

To localise a frontend 503, compare a request to `/api/v1/health/ready` through the frontend proxy with the same request through the API hostname. Compare the status, safe error body and `X-Request-Id` with the API logs and Caddy upstream status. Inspect the Vercel function's upstream URL, DNS/TLS and timeout if the API route is healthy. An upstream proxy can generate its own 503 without a Nest request. Keep request bodies, query strings and cookies out of diagnostic output.

## SMTP configuration

The API validates `SMTP_URL` and `MAIL_FROM` on startup (`AuthMail.onModuleInit`):

- `SMTP_URL` must use `smtp://` (port `587` with STARTTLS) or `smtps://` (port `465` implicit TLS) with authenticated provider credentials, for example `smtps://mailer:URL_ENCODED_PASSWORD@smtp.provider.tld:465`. URL-encode reserved characters in username or password.
- `MAIL_FROM` must match an authenticated sender domain authorized by SPF, DKIM, and DMARC (for example `Nthawi <no-reply@example.com>`).
- Outbound verification, password-reset and employee-invitation emails are encrypted at rest using `CREDENTIAL_KEY`, queued in `auth_mail`, and retried up to 8 attempts with exponential backoff. Never use Mailpit in production. Verify live email delivery as a release gate.
- The queue records `status` (`queued`, `sending`, `temporary_failure`, `permanent_failure`, `exhausted`, `accepted`), the provider message identifier, attempt count and a sanitised transport code or three-digit SMTP reply. A 4xx reply is temporary and retried; a 5xx reply, bad authentication or an invalid envelope is permanent and stops retrying. A job left in `sending` by a container restart is re-queued after five minutes. Retries reuse the encrypted payload, so the activation token is never regenerated by a delivery attempt. Idempotency keys prevent duplicate queue rows for the same logical message.
- Set `NTHAWI_MAIL_PROBE=1` on a one-off container start to run a single SMTP authentication check; it logs only `mail.smtp_verified` or `mail.smtp_unavailable`. Do not enable it permanently. Health endpoints still do not prove SMTP delivery.
- HTTP 202 confirms that the request was accepted for processing; it does not confirm delivery to the recipient. Successful SMTP submission means the provider accepted the message, not that the recipient received it. `providerAccepted` is not `confirmedDelivery`; the latter stays false until a provider delivery event is configured. Accepted queue rows are retained for seven days and terminal rows for 24 hours; alert on `mail.retry_exhausted` and inspect provider delivery/bounce logs.
- Attendance notifications use a transactional outbox with unique event keys and bounded retries. Events that exhaust eight attempts remain available for operational diagnosis and produce a sanitised `outbox.retry_exhausted` log event. Retry behavior is at-least-once where downstream acceptance can precede a process interruption; notification insertion is duplicate-safe.

The API request logger records route template, status, elapsed milliseconds, and a random request ID. Server failures log only the status and request ID. Scheduled-job diagnostics use fixed job names and counts; they omit tenant IDs, exception messages, credentials, attendance coordinates, and message contents. Readiness remains a minimal public `{ "status": "ok" }` response; an administrator-only platform health endpoint includes service status.

## Encrypted off-site backups

Use a dedicated S3-compatible bucket/account outside the VPS with a private bucket policy, object versioning/immutability where retention and legal policies allow, and restricted credentials. Restic encrypts all dump content and metadata. Store an offline copy of the Restic repository password separately from the bucket alongside a recovery copy of `CREDENTIAL_KEY` and `/opt/nthawi` configuration; losing either key renders encrypted backups or sealed database secrets unrecoverable.

### Backup database principal provisioning

On a **new** database, `20-roles.sh` creates `NOLOGIN` role `nthawi_backup` with `pg_read_all_data` and `BYPASSRLS`. Provision a separate `LOGIN NOINHERIT` principal (`nthawi_backup_login`) via a controlled DBA session and grant it `nthawi_backup` and database `CONNECT`:

```sh
cd /opt/nthawi
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml exec -T db \
  psql -v ON_ERROR_STOP=1 -U postgres -d nthawi <<'SQL'
CREATE ROLE nthawi_backup_login LOGIN NOINHERIT PASSWORD 'REPLACE_WITH_UNIQUE_URL_SAFE_PASSWORD';
GRANT CONNECT ON DATABASE nthawi TO nthawi_backup_login;
GRANT nthawi_backup TO nthawi_backup_login;
SQL
```

`NOINHERIT` ensures `nthawi_backup` privileges (`BYPASSRLS`) are assumed explicitly only via `pg_dump --role=nthawi_backup`. Never grant `nthawi_backup` or `worksure_backup` to `nthawi_app`, `nthawi_migrate`, or `worksure_app`. On existing installations (`worksure`), verify grants explicitly and grant `worksure_backup` instead.

### Password file permissions

Create `/etc/nthawi/backup.env` as `root:root` mode `0600` with `PGUSER`, `PGPASSWORD`, `RESTIC_REPOSITORY` (`s3:https://...`), `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and (for legacy installs) `BACKUP_DB_ROLE`, `RESTIC_HOST`, `RESTIC_DUMP_NAME`.

The backup container (`backend/infrastructure/backups/Dockerfile`, base `postgres:16-bookworm`) executes as the non-root `postgres` user (`uid 999`, `gid 999`) and bind-mounts `/etc/nthawi/restic-password` read-only at `/run/secrets/restic-password`. A `0600 root:root` password file cannot be read by UID `999`. Set ownership and permissions so only `root` and container GID `999` can read it:

```sh
umask 077
openssl rand -base64 48 > /etc/nthawi/restic-password
chown root:999 /etc/nthawi/restic-password
chmod 0440 /etc/nthawi/restic-password
```

Verify container readability before initializing the repository:

```sh
cd /opt/nthawi
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml build backup
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --entrypoint sh backup -c 'test -r /run/secrets/restic-password && id'
```

### Restic repository initialisation

After confirming S3 credentials and destination bucket access in `/etc/nthawi/backup.env`, initialize the Restic repository **once** from `/opt/nthawi`:

```sh
cd /opt/nthawi
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --entrypoint restic backup init
```

Run an immediate manual backup and inspect the resulting snapshot to confirm end-to-end connectivity:

```sh
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --build backup
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --entrypoint restic backup snapshots
```

### Daily backup scheduling

Schedule the backup job daily (example `01:15 UTC`) with a root-owned systemd service/timer (recommended) or root cron job. Alert on nonzero exit, overdue snapshot, low disk, or failed verification.

Example systemd units (`/etc/systemd/system/nthawi-backup.service` and `nthawi-backup.timer`):

```ini
# /etc/systemd/system/nthawi-backup.service
[Unit]
Description=Nthawi encrypted PostgreSQL backup
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
WorkingDirectory=/opt/nthawi
ExecStart=/usr/bin/docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --build backup
```

```ini
# /etc/systemd/system/nthawi-backup.timer
[Unit]
Description=Daily Nthawi encrypted PostgreSQL backup

[Timer]
OnCalendar=*-*-* 01:15:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
```

Enable with `sudo systemctl enable --now nthawi-backup.timer`. The job creates a custom-format dump (`pg_dump --format=custom --role=...`), verifies the dump catalogue (`pg_restore --list`), streams the dump into Restic (`--stdin-filename nthawi.dump`), verifies 5% of repository pack data (`restic check --read-data-subset=5%`), retains 14 daily and 8 weekly snapshots (`restic forget ... --prune`), and removes temporary files on exit. `restic check` and `pg_restore --list` are **not** restore tests.

### Isolated restore testing

**Before pilot launch and monthly thereafter**, restore a snapshot onto an **isolated** host or disposable container project (never into the running production or development database):

1. Retrieve a snapshot dump from Restic onto the isolated host (`worksure.dump` for legacy snapshots):
   ```sh
   restic dump <SNAPSHOT_ID> nthawi.dump > restored.dump
   pg_restore --list restored.dump >/dev/null
   ```
2. Start a fresh, isolated `postgis/postgis:16-3.5` instance with `20-roles.sh` (or matching `nthawi_migrate`, `nthawi_app`, `nthawi_backup`, `worksure_migrate`, `worksure_app` roles) and create a clean empty target database with matching database/schema grants and UTC timezone:
   ```sql
   CREATE DATABASE nthawi_restore_test;
   REVOKE ALL ON DATABASE nthawi_restore_test FROM PUBLIC;
   GRANT CONNECT, CREATE ON DATABASE nthawi_restore_test TO nthawi_migrate;
   GRANT CONNECT ON DATABASE nthawi_restore_test TO nthawi_app;
   GRANT CONNECT ON DATABASE nthawi_restore_test TO nthawi_backup;
   ALTER DATABASE nthawi_restore_test SET timezone TO 'UTC';
   \connect nthawi_restore_test
   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
   GRANT ALL ON SCHEMA public TO nthawi_migrate;
   GRANT USAGE ON SCHEMA public TO nthawi_app;
   ```
3. Restore with a controlled DBA login:
   ```sh
   pg_restore --exit-on-error -U postgres -d nthawi_restore_test restored.dump
   ```
4. Verify `_prisma_migrations` completion count, table row counts, partial/exclusion indexes, `FORCE ROW LEVEL SECURITY` policies, runtime role (`nthawi_app`) privileges, PostGIS `ST_Distance`, cross-tenant FK isolation, effective hours, and audit chronology.
5. Start the matching reviewed API digest against `nthawi_restore_test` with outbound SMTP isolated (for example local Mailpit), sign in to a designated recovery-test account, and record snapshot ID, checks, elapsed time, and recovery point.

Daily dumps imply up to 24 hours of potential data loss (RPO) without WAL archiving/PITR; measure RTO during drills and introduce WAL archiving/PITR when pilot objectives require tighter RPO.

## Deployment failure recovery

Never run `prisma migrate reset` or `db push`, and never automatically reverse database migrations following a deployment failure. Follow the stage reported by `release.sh`:

1. **Failure during digest validation, `pull api`, or `db` health check**: the running `api` container and database schema were not modified. Check GHCR credentials (`docker login ghcr.io`), image digest, and `db` container health (`docker compose --env-file /etc/nthawi/production.env -f /opt/nthawi/compose.production.yml logs --tail=50 db`), then re-run `release.sh`.
2. **Failure during `run --rm migrate`**: the previous `api` container was not replaced. Inspect migration output and `db` logs. Resolve the blocker or ship a reviewed forward-fix migration; do not drop tables or reset migration history.
3. **Failure during `up -d --wait db api caddy`**: inspect container status and logs:
   ```sh
   docker compose --env-file /etc/nthawi/production.env -f /opt/nthawi/compose.production.yml ps
   docker compose --env-file /etc/nthawi/production.env -f /opt/nthawi/compose.production.yml logs --tail=100 api caddy
   ```
   - If the failed release did **not** apply breaking schema changes, roll back the application by re-running `release.sh` with the **previous compatible reviewed `@sha256:` digest**.
   - If a new migration already ran and is incompatible with the previous API image, either deploy a reviewed forward-fix release or perform an intentional maintenance outage and restore from the latest verified Restic snapshot (accepting potential loss of writes since the backup).
4. **Failure during final `https://<DOMAIN>/api/v1/health/ready` verification**: `api` is running and internally healthy, and `API_IMAGE` is persisted in `/etc/nthawi/production.env`. Verify DNS resolution, Cloudflare SSL mode (**Full (strict)**), host firewall ports `80`/`443`, and `caddy` logs for ACME errors (`logs --tail=100 caddy`), then re-run `release.sh` with the same digest or verify `curl -fsS https://<DOMAIN>/api/v1/health/ready`.

## Monitoring and Malawi pilot privacy

Set external HTTPS probes on `/api/v1/health/live` and `/api/v1/health/ready`, plus the public frontend, with operator alerts. Track response status/duration by route, job backlog/retries, backup age, CPU, memory, and disk. Count attendance outcomes from scoped aggregates, not raw coordinates or credential-bearing payloads. Disable query-string/request-body capture at proxies and error collectors, including activation links.

Capture location only for a deliberate attendance action. Explain purpose, uncertainty, and correction rights to workers. Agree on access, disposal, employee access requests, retention, and backup deletion with each business and qualified Malawi privacy/employment advisers before launch. Precise coordinate retention defaults to 14 days (`LOCATION_RETENTION_DAYS`); retained receipts contain distance, not coordinates. Audit/event records have no ordinary update/delete permission. Longer-term retention and lawful deletion must be a reviewed, privileged workflow, including backup expiry. Browser GPS is not proof against spoofing.
