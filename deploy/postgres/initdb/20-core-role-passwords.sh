#!/usr/bin/env bash
# Sets the passwords of the two CORE roles created by 10-core-roles.sql, from
# the container environment (deploy/core.env on the host; never in git). Runs
# once, on an empty data directory, as POSTGRES_USER over the init socket.
# Both are required: a missing one fails initialisation loudly instead of
# leaving a role that cannot log in and an API that silently falls back.
set -euo pipefail
: "${CORE_DB_OWNER_PASSWORD:?set CORE_DB_OWNER_PASSWORD}"
: "${CORE_DB_APP_PASSWORD:?set CORE_DB_APP_PASSWORD}"
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_password="$CORE_DB_OWNER_PASSWORD" -v app_password="$CORE_DB_APP_PASSWORD" <<'EOSQL'
ALTER ROLE wasla_core_owner LOGIN PASSWORD :'owner_password';
ALTER ROLE wasla_core_app LOGIN PASSWORD :'app_password';
EOSQL
