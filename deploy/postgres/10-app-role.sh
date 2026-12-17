#!/usr/bin/env bash
# First-boot only (docker-entrypoint-initdb.d): create CORE's runtime role.
#
# POSTGRES_USER (CORE_DB_USER) is the bootstrap superuser the image creates. It
# administers the cluster and nothing connects as it at runtime. The migrate
# job, the API and the relay connect as CORE_APP_DB_USER instead: LOGIN, no
# SUPERUSER / CREATEDB / CREATEROLE / REPLICATION / BYPASSRLS. It owns the
# public schema, so the objects the migrations create are owned by it, and the
# ROW LEVEL SECURITY the migrations enable is no longer bypassed by a superuser
# connection. `btree_gist` (0010) needs no superuser in PostgreSQL 13+ but is
# created here by the administrator so the migration's IF NOT EXISTS is a no-op.
#
# The password arrives in the container environment and is passed to psql as a
# variable, never on a command line or in a log. Runs only on an EMPTY data
# directory; an existing volume is not changed (docs/hosting-readiness.md).
set -euo pipefail
: "${CORE_APP_DB_USER:?CORE_APP_DB_USER is required}"
: "${CORE_APP_DB_PASSWORD:?CORE_APP_DB_PASSWORD is required}"
if [[ "$CORE_APP_DB_USER" == "$POSTGRES_USER" ]]; then
  echo "CORE_APP_DB_USER must differ from CORE_DB_USER (the bootstrap superuser)" >&2
  exit 1
fi
psql -v ON_ERROR_STOP=1 -X -q --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_user="$CORE_APP_DB_USER" -v app_password="$CORE_APP_DB_PASSWORD" -v db="$POSTGRES_DB" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
              :'app_user', :'app_password') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'db') \gexec
SELECT format('GRANT CONNECT, TEMPORARY ON DATABASE %I TO %I', :'db', :'app_user') \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SELECT format('ALTER SCHEMA public OWNER TO %I', :'app_user') \gexec
CREATE EXTENSION IF NOT EXISTS btree_gist;
SQL
