#!/bin/sh
# Sourced by the official Postgres entrypoint on a fresh development database.
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  -v app_password="$APP_DB_PASSWORD" -v migration_password="$MIGRATION_DB_PASSWORD" \
  -v database="$POSTGRES_DB" <<'SQL'
-- Existing Prisma migrations grant object privileges and scheduler RLS to these roles.
CREATE ROLE worksure_migrate NOLOGIN;
CREATE ROLE worksure_app NOLOGIN;
CREATE ROLE nthawi_migrate LOGIN PASSWORD :'migration_password' NOSUPERUSER NOBYPASSRLS IN ROLE worksure_migrate;
CREATE ROLE nthawi_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE IN ROLE worksure_app;
CREATE ROLE nthawi_backup NOLOGIN BYPASSRLS;
GRANT pg_read_all_data TO nthawi_backup;
CREATE ROLE nthawi_admin NOLOGIN;
REVOKE ALL ON DATABASE :"database" FROM PUBLIC;
GRANT CONNECT, CREATE ON DATABASE :"database" TO nthawi_migrate;
GRANT CONNECT ON DATABASE :"database" TO nthawi_app;
GRANT CONNECT ON DATABASE :"database" TO nthawi_backup;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT ALL ON SCHEMA public TO nthawi_migrate;
GRANT USAGE ON SCHEMA public TO nthawi_app;
ALTER DATABASE :"database" SET timezone TO 'UTC';
SQL
