#!/usr/bin/env bash
# Isolated restore drill: restores a backup into a scratch database on the same
# server, compares the row count of every table against the live database, and
# drops the scratch database. Exits non-zero on any mismatch.
#
#   deploy/restore-drill.sh deploy/backups/wasla-core-<stamp>.dump
#
# Runs through `docker compose exec postgres`, so it needs no client on the host.
set -euo pipefail
dump="${1:?usage: restore-drill.sh <dump file>}"
compose=(docker compose -f "$(dirname "$0")/compose.yaml" --env-file "${CORE_ENV_FILE:-$(dirname "$0")/core.env}")
user="${CORE_DB_USER:-wasla_core}"; db="${CORE_DB_NAME:-wasla_core}"; scratch="restore_drill_$(date +%s)"
start=$(date +%s)
"${compose[@]}" exec -T postgres createdb -U "$user" "$scratch"
"${compose[@]}" exec -T postgres pg_restore -U "$user" -d "$scratch" --no-owner < "$dump"
counts() {
  "${compose[@]}" exec -T postgres psql -U "$user" -d "$1" -tAc \
    "SELECT string_agg(t || '=' || n, ',' ORDER BY t) FROM (
       SELECT c.relname AS t, (xpath('/row/n/text()', query_to_xml(format('select count(*) as n from %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint AS n
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind = 'r' AND n.nspname = 'public') s"
}
live="$(counts "$db")"; restored="$(counts "$scratch")"
"${compose[@]}" exec -T postgres dropdb -U "$user" "$scratch"
tables=$(echo "$live" | tr ',' '\n' | wc -l)
if [[ "$live" != "$restored" ]]; then
  echo "{\"component\":\"restore-drill\",\"result\":\"mismatch\",\"live\":\"$live\",\"restored\":\"$restored\"}"; exit 1
fi
echo "{\"component\":\"restore-drill\",\"result\":\"match\",\"tables\":$tables,\"seconds\":$(( $(date +%s) - start ))}"
