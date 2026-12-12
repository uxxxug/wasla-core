#!/usr/bin/env bash
# WASLA logical backup, encrypted before it touches disk (docs/backup-dr.md §4).
#
#   BACKUP_AGE_RECIPIENTS="age1… age1…" BACKUP_DIR=/var/backups/wasla \
#   PGHOST=… PGUSER=wasla_backup PGPASSWORD=… PGDATABASE=wasla_core \
#   deploy/backup/backup.sh
#
# What it does, in order, and why each step is there:
#   1. Opens ONE read-only REPEATABLE READ transaction and exports its snapshot.
#   2. pg_dump --snapshot=<that snapshot> streams the custom-format dump straight
#      into `age` — the plaintext dump never exists on disk.
#   3. The per-table row counts and content hashes (stats.sql) are computed in
#      the SAME snapshot, so the manifest describes exactly the dumped data and
#      a restore can be compared against it later, on another site, without
#      the live database (which has moved on, or no longer exists).
#   4. sha256 of the ciphertext, then a manifest (no secret in it) is written.
#   5. Local retention on the run site only (BACKUP_KEEP, default 14 sets).
#      Off-site copies are never deleted by this host: see replicate.sh.
#
# Fails closed:
#   - no recipient            -> exit 2, nothing written (no plaintext mode exists)
#   - no destination          -> exit 2 (BACKUP_DIR empty), nothing written
#   - a set with the same name already exists -> exit 2; an existing backup is
#     never replaced (write-once: published by hard link, which cannot overwrite)
#   - the published files do not re-read to the recorded sha256 / age header
#     -> exit 1, the set is withdrawn
#   - role cannot bypass RLS  -> pg_dump / stats refuse (row_security=off), exit 1
#   - any pipeline stage fails -> partial files removed, exit 1
#
# The backup role needs only: LOGIN, BYPASSRLS, pg_read_all_data
# (deploy/postgres/roles.sql). It cannot write, and it holds no decryption key.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
service="${BACKUP_SERVICE:-wasla-core}"
dir="${BACKUP_DIR:-}"
keep="${BACKUP_KEEP:-14}"
recipients="${BACKUP_AGE_RECIPIENTS:-${AGE_RECIPIENT:-}}"

# Optional node_exporter textfile metric (alerts: deploy/observability/alerts.yml).
textfile_metric() { # file-stem metric labels value
  [[ -n "${BACKUP_METRICS_DIR:-}" && -d "${BACKUP_METRICS_DIR}" ]] || return 0
  local f="$BACKUP_METRICS_DIR/$1.prom"
  printf '# HELP %s Unix time of the last verified success (deploy/backup).\n# TYPE %s gauge\n%s{%s} %s\n' "$2" "$2" "$2" "$3" "$4" > "$f.$$" && chmod 0644 "$f.$$" && mv "$f.$$" "$f"
}
log() { printf '{"component":"backup","service":"%s","event":"%s"%s}\n' "$service" "$1" "${2:-}" >&2; }

if [[ -z "$dir" ]]; then
  log refused ',"reason":"no_backup_destination","detail":"BACKUP_DIR is empty; nothing is written"'
  exit 2
fi
if [[ -z "${recipients// /}" ]]; then
  log refused ',"reason":"no_age_recipient","detail":"BACKUP_AGE_RECIPIENTS is empty; an unencrypted backup is never written"'
  exit 2
fi
[[ "$service" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { log refused ',"reason":"invalid_BACKUP_SERVICE"'; exit 2; }
command -v age >/dev/null || { log refused ',"reason":"age_not_installed"'; exit 2; }
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || { log refused ',"reason":"invalid_BACKUP_KEEP"'; exit 2; }

age_args=()
for r in ${recipients//,/ }; do
  [[ "$r" =~ ^age1[0-9a-z]{58}$ ]] || { log refused ',"reason":"malformed_age_recipient"'; exit 2; }
  age_args+=(-r "$r")
done

mkdir -p "$dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="${service}-${stamp}"
artefact="$dir/${base}.dump.age"
manifest="$dir/${base}.manifest.json"
for f in "$artefact" "$artefact.sha256" "$manifest"; do
  [[ ! -e "$f" ]] || { log refused ',"reason":"already_exists_write_once","detail":"a backup set with this name exists and is never replaced"'; exit 2; }
done
tmp="$(mktemp -d "$dir/.tmp-${base}-XXXX")"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT
started=$(date +%s.%N)

# One session holds the snapshot open for the whole dump.
coproc PSQL { PGOPTIONS="-c row_security=off -c default_transaction_read_only=on" psql -X -qAt -v ON_ERROR_STOP=1; }
send() { printf '%s\n' "$1" >&"${PSQL[1]}"; }
recv() { # read lines until the marker; print everything before it
  local line out=""
  while IFS= read -r -u "${PSQL[0]}" line; do
    [[ "$line" == "__WASLA_END__" ]] && { printf '%s' "$out"; return 0; }
    out+="$line"
  done
  return 1
}
send "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;"
send "SELECT pg_export_snapshot();"
send '\echo __WASLA_END__'
snapshot="$(recv)" || { log failed ',"stage":"snapshot"'; exit 1; }
[[ -n "$snapshot" ]] || { log failed ',"stage":"snapshot"'; exit 1; }

# 2. dump -> age, no plaintext on disk.
if ! PGOPTIONS="-c row_security=off" pg_dump --format=custom --no-owner --snapshot="$snapshot" \
      | age "${age_args[@]}" -o "$tmp/artefact"; then
  log failed ',"stage":"dump_or_encrypt"'
  exit 1
fi

# 3. fingerprints in the same snapshot.
send "\\i $here/stats.sql"
send '\echo __WASLA_END__'
tables="$(recv)" || { log failed ',"stage":"stats"'; exit 1; }
send "SELECT json_build_object('server_version', current_setting('server_version'), 'database', current_database(), 'migrations', (SELECT coalesce(json_agg(version ORDER BY version), '[]'::json) FROM schema_migrations));"
send '\echo __WASLA_END__'
meta="$(recv)" || { log failed ',"stage":"meta"'; exit 1; }
send "COMMIT;"
send '\q'
wait "$PSQL_PID" 2>/dev/null || true

sha="$(sha256sum "$tmp/artefact" | cut -d' ' -f1)"
bytes="$(stat -c %s "$tmp/artefact")"
finished=$(date +%s.%N)
seconds="$(awk "BEGIN{printf \"%.3f\", $finished-$started}")"
# Every interpolated value is validated above (hex digest, integers, age
# recipients matching ^age1[0-9a-z]{58}$, a generated file name) or is JSON
# produced by PostgreSQL itself, so the manifest needs no jq/node on the host.
recipients_json="$(printf '"%s",' ${recipients//,/ })"
cat > "$tmp/manifest" <<JSON
{"format":"wasla-backup-manifest/1","service":"$service","artefact":"$(basename "$artefact")","sha256":"$sha","bytes":$bytes,
 "created_utc":"$stamp","encryption":{"tool":"age","recipients":[${recipients_json%,}]},
 "dump":{"tool":"pg_dump","format":"custom","snapshot_consistent":true},
 "source":$meta,
 "tables":$tables,
 "seconds":$seconds}
JSON
printf '%s  %s\n' "$sha" "$(basename "$artefact")" > "$tmp/sha256"
chmod 0444 "$tmp/artefact" "$tmp/manifest" "$tmp/sha256"

# Publish write-once. `ln` (a hard link in the same directory tree) fails when
# the target exists, atomically, so a concurrent or same-second run can never
# replace a set that is already there; `mv` would silently overwrite it.
published=()
publish() { # tmp-name final-path
  if ln -- "$tmp/$1" "$2" 2>/dev/null; then published+=("$2"); return 0; fi
  for p in "${published[@]}"; do rm -f -- "$p"; done
  log refused ',"reason":"already_exists_write_once","stage":"publish"'
  exit 2
}
publish artefact "$artefact"
publish manifest "$manifest"
publish sha256 "$artefact.sha256"

# Post-write verification: re-read what is now on disk, not what we meant to write.
withdraw() { for p in "${published[@]}"; do rm -f -- "$p"; done; log failed ",\"stage\":\"post_write_verify\",\"reason\":\"$1\""; exit 1; }
[[ "$(sha256sum "$artefact" | cut -d' ' -f1)" == "$sha" ]] || withdraw artefact_sha256
[[ "$(cut -d' ' -f1 "$artefact.sha256")" == "$sha" ]] || withdraw sha256_file
grep -q "\"sha256\":\"$sha\"" "$manifest" || withdraw manifest_sha256
[[ "$(head -n 1 "$artefact")" == "age-encryption.org/v1" ]] || withdraw not_age_ciphertext
[[ "$(stat -c %s "$artefact")" == "$bytes" ]] || withdraw size

# 5. local retention (run site staging only).
ls -1t "$dir"/"$service"-*.dump.age 2>/dev/null | tail -n +"$((keep + 1))" | while read -r old; do
  rm -f "$old" "$old.sha256" "${old%.dump.age}.manifest.json"
done

textfile_metric "wasla_backup_${service}" wasla_backup_last_success_timestamp_seconds "service=\"$service\"" "$(date +%s)"
table_count="$(printf '%s' "$tables" | grep -o '"name"' | wc -l)"
printf '{"component":"backup","service":"%s","result":"ok","post_write_verified":true,"artefact":"%s","manifest":"%s","sha256":"%s","bytes":%s,"tables":%s}\n' \
  "$service" "$(basename "$artefact")" "$(basename "$manifest")" "$sha" "$bytes" "$table_count"
