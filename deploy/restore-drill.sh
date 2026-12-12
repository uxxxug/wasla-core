#!/usr/bin/env bash
# Isolated restore drill for the single-host bundle: decrypts an encrypted
# backup set produced by the compose `backup` service, restores it into a
# scratch database on the same PostgreSQL container, and compares every
# table's row count AND content hash against the backup's own manifest (taken
# in the dump's snapshot, deploy/backup/stats.sql) and the applied migrations
# against the manifest's. Drops the scratch database.
# Exits non-zero on any mismatch. The plaintext dump never touches disk.
#
#   CORE_BACKUP_AGE_IDENTITY=/secure/restore.key \
#   deploy/restore-drill.sh deploy/backups/wasla-core-<stamp>.dump.age
#
# Runs through `docker compose exec postgres`, so it needs only age and jq on
# the host. For a restore on ANOTHER site (no compose), use
# deploy/backup/restore-verify.sh.
set -euo pipefail
artefact="${1:?usage: restore-drill.sh <file.dump.age>}"
identity="${CORE_BACKUP_AGE_IDENTITY:?CORE_BACKUP_AGE_IDENTITY (age identity file of the restore key holder) is required}"
here="$(cd "$(dirname "$0")" && pwd)"
manifest="${artefact%.dump.age}.manifest.json"
compose=(docker compose -f "$here/compose.yaml" --env-file "${CORE_ENV_FILE:-$here/core.env}")
user="${CORE_DB_USER:-wasla_core}"; scratch="restore_drill_$(date +%s)"
out() { echo "{\"component\":\"restore-drill\",$1}"; }
start=$(date +%s)

[[ "$(sha256sum "$artefact" | cut -d' ' -f1)" == "$(cut -d' ' -f1 "$artefact.sha256")" ]] || { out '"result":"checksum_mismatch"'; exit 1; }
[[ "$(sha256sum "$artefact" | cut -d' ' -f1)" == "$(jq -r .sha256 "$manifest")" ]] || { out '"result":"manifest_checksum_mismatch"'; exit 1; }
"${compose[@]}" exec -T postgres createdb -U "$user" "$scratch"
trap '"${compose[@]}" exec -T postgres dropdb -U "$user" --if-exists "$scratch" >/dev/null 2>&1 || true' EXIT
age -d -i "$identity" "$artefact" \
  | "${compose[@]}" exec -T postgres pg_restore -U "$user" -d "$scratch" --no-owner --exit-on-error --single-transaction
restored="$("${compose[@]}" exec -T postgres psql -X -qAt -U "$user" -d "$scratch" -v ON_ERROR_STOP=1 -f - < "$here/backup/stats.sql" | jq -cS .)"
expected="$(jq -cS .tables "$manifest")"
restored_migrations="$("${compose[@]}" exec -T postgres psql -X -qAt -U "$user" -d "$scratch" -v ON_ERROR_STOP=1 \
  -c "select coalesce(json_agg(version order by version), '[]'::json) from schema_migrations" | jq -cS .)"
[[ "$restored_migrations" == "$(jq -cS .source.migrations "$manifest")" ]] || { out '"result":"migrations_mismatch"'; exit 1; }
[[ "$(jq -r .artefact "$manifest")" == "$(basename "$artefact")" ]] || { out '"result":"manifest_names_another_artefact"'; exit 1; }
tables="$(jq 'length' <<<"$expected")"
if [[ "$restored" != "$expected" ]]; then
  out "\"result\":\"mismatch\",\"tables\":$tables"; exit 1
fi
out "\"result\":\"match\",\"tables\":$tables,\"rows\":$(jq '[.[].rows]|add' <<<"$restored"),\"seconds\":$(( $(date +%s) - start ))"
