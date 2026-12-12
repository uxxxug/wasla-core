#!/usr/bin/env bash
# Restore one encrypted backup set into a NEW database and prove it is the data
# the manifest describes (docs/backup-dr.md §6). Usable on any site that holds a
# copy and the restore key; needs no access to the original database.
#
#   RESTORE_AGE_IDENTITY=/secure/owner-restore.key \
#   RESTORE_ADMIN_URL=postgresql://admin@127.0.0.1:5432 \
#   deploy/backup/restore-verify.sh /srv/site-c/wasla-core-<stamp>.dump.age <new_database_name>
#
# Order, each step fail-closed:
#   1. ciphertext sha256 == .sha256 file == manifest.sha256 (tamper / bit-rot);
#   2. the target database must NOT exist (never restores over live data);
#   3. age -d | pg_restore --exit-on-error --single-transaction (no plaintext file);
#   4. stats.sql on the restored database == manifest.tables, exactly
#      (every table, row count and content hash), and the migration list matches;
#   5. the manifest names THIS artefact and format wasla-backup-manifest/1 (checked
#      before step 2), and the restoring server's major version is not older
#      than the source's (both recorded in the output line).
# Prints one JSON line with the measured restore seconds (the data RTO part).
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
artefact="${1:?usage: restore-verify.sh <file.dump.age> <new_database>}"
target="${2:?usage: restore-verify.sh <file.dump.age> <new_database>}"
identity="${RESTORE_AGE_IDENTITY:?RESTORE_AGE_IDENTITY (path to the age identity file) is required}"
admin="${RESTORE_ADMIN_URL:?RESTORE_ADMIN_URL (postgresql://user[:pass]@host:port, no database) is required}"
manifest="${artefact%.dump.age}.manifest.json"
# Optional node_exporter textfile metric (alerts: deploy/observability/alerts.yml).
textfile_metric() { # file-stem metric labels value
  [[ -n "${BACKUP_METRICS_DIR:-}" && -d "${BACKUP_METRICS_DIR}" ]] || return 0
  local f="$BACKUP_METRICS_DIR/$1.prom"
  printf '# HELP %s Unix time of the last verified success (deploy/backup).\n# TYPE %s gauge\n%s{%s} %s\n' "$2" "$2" "$2" "$3" "$4" > "$f.$$" && chmod 0644 "$f.$$" && mv "$f.$$" "$f"
}
out() { echo "{\"component\":\"restore-verify\",\"target\":\"$target\",$1}"; }

[[ "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || { out '"result":"refused","reason":"invalid_database_name"'; exit 2; }
for f in "$artefact" "$artefact.sha256" "$manifest" "$identity"; do
  [[ -s "$f" ]] || { out "\"result\":\"refused\",\"reason\":\"missing_file\",\"file\":\"$(basename "$f")\""; exit 2; }
done

start=$(date +%s.%N)
actual="$(sha256sum "$artefact" | cut -d' ' -f1)"
recorded="$(cut -d' ' -f1 "$artefact.sha256")"
in_manifest="$(grep -o '"sha256":"[0-9a-f]\{64\}"' "$manifest" | head -1 | cut -d'"' -f4)"
if [[ "$actual" != "$recorded" || "$actual" != "$in_manifest" ]]; then
  out '"result":"refused","reason":"checksum_mismatch"'; exit 1
fi

field() { # first string value of key $1 in the manifest, "" when absent (JSON may space around ':')
  { grep -o "\"$1\" *: *\"[^\"]*\"" "$manifest" || true; } | head -1 | sed -E 's/.*: *"([^"]*)"$/\1/'
}
manifest_format="$(field format)"
manifest_artefact="$(field artefact)"
if [[ "$manifest_format" != "wasla-backup-manifest/1" || "$manifest_artefact" != "$(basename "$artefact")" ]]; then
  out '"result":"refused","reason":"manifest_does_not_describe_artefact"'; exit 1
fi
source_version="$(field server_version)"
restore_version="$(psql -X "$admin/postgres" -qAtc "show server_version")"
[[ -n "$source_version" ]] || { out '"result":"refused","reason":"manifest_without_server_version"'; exit 1; }
if (( ${restore_version%%[.]*} < ${source_version%%[.]*} )); then
  out "\"result\":\"refused\",\"reason\":\"restore_server_older_than_source\",\"source_server\":\"$source_version\",\"restore_server\":\"$restore_version\""; exit 2
fi

exists="$(psql -X "$admin/postgres" -qAtc "select 1 from pg_database where datname = '$target'")"
[[ -z "$exists" ]] || { out '"result":"refused","reason":"target_database_exists"'; exit 2; }
psql -X "$admin/postgres" -qAt -v ON_ERROR_STOP=1 -c "create database \"$target\"" >/dev/null

if ! age -d -i "$identity" "$artefact" | pg_restore --exit-on-error --single-transaction --no-owner -d "$admin/$target"; then
  psql -X "$admin/postgres" -qAtc "drop database if exists \"$target\"" >/dev/null || true
  out '"result":"failed","reason":"decrypt_or_restore_failed"'; exit 1
fi
restored_at=$(date +%s.%N)

restored_tables="$(psql -X "$admin/$target" -qAt -v ON_ERROR_STOP=1 -f "$here/stats.sql")"
restored_migrations="$(psql -X "$admin/$target" -qAt -v ON_ERROR_STOP=1 -c "select coalesce(json_agg(version order by version), '[]'::json) from schema_migrations")"

# Compare as canonical JSON (key order and whitespace independent).
canon() { # $1 = dotted path into the document, empty = whole document
  if command -v jq >/dev/null; then jq -cS ".${1:-}" | sed 's/^null$//'
  else node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const sort=v=>Array.isArray(v)?v.map(sort):v&&typeof v==="object"?Object.fromEntries(Object.keys(v).sort().map(k=>[k,sort(v[k])])):v;let v=JSON.parse(s);for(const p of (process.argv[1]||"").split(".").filter(Boolean))v=v[p];process.stdout.write(JSON.stringify(sort(v)))})' "${1:-}"
  fi
}
want_tables="$(canon tables < "$manifest")"
want_migrations="$(canon source.migrations < "$manifest")"
got_tables="$(printf '%s' "$restored_tables" | canon)"
got_migrations="$(printf '%s' "$restored_migrations" | canon)"
verified_at=$(date +%s.%N)
tables_n="$(printf '%s' "$got_tables" | grep -o '"name"' | wc -l)"
rows_n="$(printf '%s' "$got_tables" | grep -o '"rows":[0-9]*' | cut -d: -f2 | awk '{s+=$1} END{print s+0}')"
secs() { awk "BEGIN{printf \"%.3f\", $1-$2}"; }

if [[ "$want_tables" != "$got_tables" || "$want_migrations" != "$got_migrations" ]]; then
  diff <(printf '%s' "$want_tables" | tr '{' '\n') <(printf '%s' "$got_tables" | tr '{' '\n') | head -20 >&2 || true
  out "\"result\":\"mismatch\",\"tables\":$tables_n"; exit 1
fi
service="$(grep -o '"service":"[a-z0-9-]*"' "$manifest" | head -1 | cut -d'"' -f4)"
textfile_metric "wasla_restore_drill_${service}" wasla_restore_drill_last_success_timestamp_seconds "service=\"$service\"" "$(date +%s)"
out "\"result\":\"match\",\"source_server\":\"$source_version\",\"restore_server\":\"$restore_version\",\"migrations\":$(printf '%s' "$got_migrations" | grep -o '"' | wc -l | awk '{print $1/2}'),\"tables\":$tables_n,\"rows\":${rows_n:-null},\"restore_seconds\":$(secs "$restored_at" "$start"),\"total_seconds\":$(secs "$verified_at" "$start")"
