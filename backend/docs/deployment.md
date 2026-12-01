# Pilot release and recovery

**Release gates:** complete the live browser/device journey, inspect dependency advisories, test the exact release images and migrations against a restored copy, enroll admin MFA, test SMTP and independently restore an encrypted off-site backup. See `implementation-progress.md` for the verification actually performed. A single Ubuntu VPS is not highly available. Start sizing at 2 vCPU, 4 GB RAM and 60–80 GB SSD; measure rather than promising capacity.

## Host and release

- Use supported Ubuntu, automatic security updates, SSH keys, a restricted deploy account and NTP. Expose HTTPS/HTTP and SSH restricted to operator addresses. Do not publish Docker daemon, DB, API, Mailpit or backup ports. Audit Docker's firewall rules separately from UFW.
- Install `backend/compose.production.yml` as `/opt/nthawi/compose.production.yml` and `backend/infrastructure/` as `/opt/nthawi/infrastructure/`. Set a Cloudflare DNS record and **Full (strict)** TLS for the API's `DOMAIN`. Allow Caddy to obtain certificates. Keep its data/config volumes and the DB volume persistent. No development Compose overlay in production.
- In root-owned `/etc/nthawi/production.env`, set `DOMAIN`, `APP_ORIGIN` (the external frontend's HTTPS origin), independent URL-safe database passwords, `CREDENTIAL_KEY`, `SMTP_URL` (authenticated TLS), `MAIL_FROM`, `API_IMAGE` and optional monitoring config. Restrict file and Docker socket access. The DB init script runs only on a fresh volume. Bootstrap a separate read-only backup login as described below.
- Before the first deployment, a repository administrator must create `production` under **Settings → Environments**, configure required reviewers and add these **environment secrets**:
  - `DEPLOY_HOST`: SSH destination in `user@hostname` format.
  - `DEPLOY_KEY`: private SSH key for the restricted deploy account.
  - `DEPLOY_KNOWN_HOSTS`: verified `known_hosts` entry for that host.
- Protect Git tags and deployment workflow branches. Approve exact tested digests and SQL compatibility. On the VPS configure the release command's `DOMAIN` and private registry pull access. Make the operator-installed release script executable. Only verified image tags are published automatically; deployment is manual.
- Run the release script with the API image digest. It pulls the image, runs `migrate deploy`, starts services and checks readiness. Do not run `prisma migrate reset` or `db push`. For an application rollback, supply the previous compatible API digest. Database rollback is a separate reviewed forward fix or outage + restore, with potential loss of writes since backup.

### Existing installations

Before the first release under the new name, keep the existing secrets and select the same Compose project and database. In the Compose env file, set `COMPOSE_PROJECT_NAME` to the original project (previous defaults: `worksure` in production, `worksure-dev` locally), `POSTGRES_DB` to the existing database name, `APP_DB_USER=worksure_app` and `MIGRATION_DB_USER=worksure_migrate`. This reuses the original volumes, roles and migration history. For a locally run API, keep its existing database URLs. Fresh installs use `nthawi_app` and `nthawi_migrate`; their privileges include the roles referenced by the original migrations.

On the server, install the new configuration under `/opt/nthawi` and move the protected environment and backup secrets to `/etc/nthawi`. In `backup.env`, set `BACKUP_DB_ROLE=worksure_backup`, `RESTIC_HOST=worksure-db` and `RESTIC_DUMP_NAME=worksure.dump` to continue the original backup series. When cutting over from the bundled web service, route the frontend hostname to its new host and set `APP_ORIGIN` accordingly. To keep existing browser sessions, retain the browser-visible API hostname or same-origin proxy.

## Encrypted off-site backups

Use a separate S3-compatible account/bucket outside the VPS, with a private policy, versioning/immutability where retention and legal policies allow, and restricted restore credentials. Restic encrypts content and metadata. Store its high-entropy repository password offline, separately from the bucket, with a recovery copy of `CREDENTIAL_KEY` and infrastructure configuration. Loss of either key can make recovery incomplete.

On a **new** database, the bootstrap script creates NOLOGIN `nthawi_backup` with read-all-data and BYPASSRLS. Provision a separate `LOGIN NOINHERIT` backup principal via a controlled DBA session; grant it `nthawi_backup` and CONNECT to the database. Only `pg_dump --role=nthawi_backup` should use it. Never grant that role to the API. On existing installs verify the grants explicitly. Configure `/etc/nthawi/backup.env` with `PGUSER`, `PGPASSWORD`, `RESTIC_REPOSITORY=s3:https://…/…`, separate AWS credentials, and the password file mount readable only by the backup process. Initialise a new restic repository once after verifying the destination.

Schedule the following using a root-owned systemd timer or cron daily (example 01:15 UTC). Alert on nonzero exit, overdue snapshot, low disk, or failed verification:

```sh
cd /opt/nthawi
docker compose --env-file /etc/nthawi/production.env -f compose.production.yml run --rm --build backup
```

The job verifies the dump catalogue, encrypts and uploads, checks a subset of remote data, and retains 14 daily and 8 weekly recovery points. `restic check` and `pg_restore --list` are not restore tests.

**Before pilot and monthly:** retrieve a snapshot onto an isolated host (`restic dump SNAPSHOT nthawi.dump > restored.dump`, using the original filename for older snapshots), provision matching PostgreSQL/PostGIS, roles and a new empty database, then `pg_restore --exit-on-error -d NEW_DATABASE restored.dump` with a controlled restore login. Retain recorded grants, extensions, policies and ownership. Check migration versions, row counts, partial indexes, cross-tenant FK rejection, RLS with the runtime role, effective hours and audit chronology. Start the matching API and sign in to a designated recovery-test account; disable outbound emails/jobs until isolated. Record snapshot ID, checks, elapsed time and recovery point. Never restore into a running customer database.

Daily dumps imply up to one day of data loss; there is no PITR or standby. Measure recovery time in drills. Introduce WAL archiving/PITR when pilot recovery objectives require it.

## Monitoring and Malawi pilot privacy

Set external UptimeRobot HTTPS probes on `/api/v1/health/live` and `/api/v1/health/ready`, plus the public site, with operator alerts. Track response status/duration by route, job backlog/retries, backup age, CPU, memory and disk. Count attendance outcomes from scoped aggregates, not raw coordinates or credential-bearing payloads. Disable query-string/request-body capture at proxies and error collectors, including activation links.

Capture location only for a deliberate attendance action. Explain purpose, uncertainty and correction rights to workers. Agree on access, disposal, employee access requests, retention and backup deletion with each business and qualified Malawi privacy/employment advisers before launch. Precise coordinate retention defaults to 14 days (`LOCATION_RETENTION_DAYS`); retained receipts contain distance, not coordinates. Audit/event records have no ordinary update/delete permission. Longer-term retention and lawful deletion must be a reviewed, privileged workflow, including backup expiry. Browser GPS is not proof against spoofing.
