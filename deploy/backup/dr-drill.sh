#!/usr/bin/env bash
# Multi-site disaster-recovery drill on throwaway infrastructure
# (docs/backup-dr.md §7). Run by the CI job `backup-dr` on every push, and by
# an operator on any machine with PostgreSQL client tools, age, and Node.
#
#   PG_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:5432 deploy/backup/dr-drill.sh
#
# Simulates the three sites as three directories on one machine. It proves the
# MECHANISM (encryption, privilege separation, write-once replication,
# restore-from-another-site, exact verification, fail-closed negatives) — it
# does NOT prove that a real off-site copy exists. None does yet.
#
#   run site       : the live database + local staging directory
#   backup site    : second copy (write-once, read-only files)
#   recovery site  : third copy, restored from after the run site is destroyed
#
# Refuses any database host that is not loopback.
set -euo pipefail
umask 077

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
core="$(cd "$here/../.." && pwd)"
admin="${PG_ADMIN_URL:?PG_ADMIN_URL is required (postgresql://user:pass@127.0.0.1:5432, no database)}"
work="${DR_DRILL_WORK:-$(mktemp -d)}"
port="${DR_DRILL_PORT:-18181}"
live_db="dr_drill_live"; recovered_db="dr_drill_recovered"
evidence="$work/evidence.json"
mkdir -p "$work"/{run,site-backup,site-recovery,keys,logs,metrics}
export BACKUP_METRICS_DIR="$work/metrics"

host="$(printf '%s' "$admin" | sed -E 's#^[a-z]+://([^@]*@)?([^:/]+).*#\2#')"
case "$host" in 127.0.0.1|localhost) ;; *) echo "dr-drill: refusing non-loopback database host '$host'" >&2; exit 2 ;; esac

steps=()
pass() { steps+=("{\"step\":\"$1\",\"result\":\"pass\"${2:-}}"); echo "dr-drill: PASS $1 ${2:-}"; }
fail() { echo "dr-drill: FAIL $1 ${2:-}" >&2; exit 1; }
expect_fail() { # name, command...: the command MUST exit non-zero
  local name="$1"; shift
  if "$@" >"$work/logs/$name.log" 2>&1; then fail "$name" "(succeeded but must be refused)"; fi
  pass "$name" ",\"refused_with\":$(tail -n 1 "$work/logs/$name.log" | head -c 300 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.stringify(s.trim())))')"
}
psql_admin() { PGOPTIONS="-c client_min_messages=warning" psql -X "$admin/postgres" -qAt -v ON_ERROR_STOP=1 -c "$1"; }
api_pid=""
stop_api() { [[ -n "$api_pid" ]] && kill "$api_pid" 2>/dev/null && wait "$api_pid" 2>/dev/null; api_pid=""; return 0; }
trap stop_api EXIT
start_api() { # database
  ( cd "$core" && NODE_ENV=production PORT="$port" DATABASE_URL="$admin/$1" exec node dist/server.js ) >"$work/logs/api-$1.log" 2>&1 &
  api_pid=$!
  for _ in $(seq 1 60); do curl -fsS "http://127.0.0.1:$port/ready" >/dev/null 2>&1 && return 0; sleep 0.5; done
  fail "api_ready_$1"
}
identity() { curl -fsS -X POST "http://127.0.0.1:$port/v1/identities" -H 'content-type: application/json' \
  -d "{\"channel_type\":\"telegram\",\"external_id\":\"$1\"}"; }

# --- 0. clean slate -----------------------------------------------------------
psql_admin "drop database if exists $live_db with (force)"
psql_admin "drop database if exists $recovered_db with (force)"
for d in tamper wrongkey edited; do psql_admin "drop database if exists dr_drill_neg_$d with (force)"; done
psql_admin "drop role if exists wasla_backup" 2>/dev/null || true
psql_admin "create database $live_db"

# --- 1. live run site with real CORE data ----------------------------------------
( cd "$core" && DATABASE_URL="$admin/$live_db" node scripts/db-migrate.mjs up ) >"$work/logs/migrate.log"
org="$(cd "$core" && DATABASE_URL="$admin/$live_db" node dist/platform/bootstrap/organization-main.js --key dr-drill --name "DR Drill" --country SA)"
org_id="$(printf '%s' "$org" | sed -E 's/.*"organization_id":"([^"]+)".*/\1/')"
for svc in wasla-market wasla-trust wasla-move; do
  ( cd "$core" && DATABASE_URL="$admin/$live_db" node dist/platform/bootstrap/main.js --service-name "$svc" --organization "$org_id" --roles service ) >/dev/null
done
start_api "$live_db"
for i in $(seq 1 25); do identity "dr-drill-$i" >/dev/null; done
before="$(identity dr-drill-7)"; printf '%s' "$before" | grep -q '"created":false' || fail live_identity_idempotent
stop_api
pass live_site_seeded ",\"organization\":true,\"service_credentials\":3,\"identities\":25"

# --- 2. separated privileges -------------------------------------------------------
backup_pw="$(openssl rand -hex 24)"
psql -X "$admin/$live_db" -q -v backup_password="$backup_pw" -f "$core/deploy/postgres/roles.sql" >/dev/null
b_url="$(printf '%s' "$admin" | sed -E "s#^([a-z]+://)[^@]*@#\1wasla_backup:${backup_pw}@#")"
expect_fail backup_role_cannot_write psql -X "$b_url/$live_db" -qAt -v ON_ERROR_STOP=1 \
  -c "set default_transaction_read_only=off" -c "insert into schema_migrations(version) values ('dr-drill-intruder')"
expect_fail backup_role_cannot_drop psql -X "$b_url/$live_db" -qAt -v ON_ERROR_STOP=1 \
  -c "set default_transaction_read_only=off" -c "drop table schema_migrations"
expect_fail backup_role_cannot_create_db psql -X "$b_url/postgres" -qAt -v ON_ERROR_STOP=1 \
  -c "set default_transaction_read_only=off" -c "create database dr_drill_intruder"

# --- 3. keys: the writer gets ONLY public keys ------------------------------------
age-keygen -o "$work/keys/owner-restore.key" 2>/dev/null
age-keygen -o "$work/keys/wrong.key" 2>/dev/null
recipient="$(age-keygen -y "$work/keys/owner-restore.key")"

backup() { # extra env assignments as args
  env "$@" BACKUP_DIR="$work/run" PGHOST="$host" PGPORT="$(printf '%s' "$admin" | sed -E 's#.*:([0-9]+)$#\1#')" \
    PGUSER=wasla_backup PGPASSWORD="$backup_pw" PGDATABASE="$live_db" bash "$here/backup.sh"
}
expect_fail backup_refuses_without_recipient backup BACKUP_AGE_RECIPIENTS=
expect_fail backup_refuses_malformed_recipient backup BACKUP_AGE_RECIPIENTS=age1notakey
[[ -z "$(ls -A "$work/run")" ]] || fail refused_backups_wrote_nothing
pass refused_backups_wrote_nothing

# --- 4. backup as the least-privilege role ------------------------------------------
backup BACKUP_AGE_RECIPIENTS="$recipient" > "$work/logs/backup.json"
artefact="$(ls -1 "$work/run"/*.dump.age)"
if age -d -i "$work/keys/wrong.key" "$artefact" >/dev/null 2>&1; then fail ciphertext_not_readable_without_key; fi
if head -c 5 "$artefact" | grep -q PGDMP; then fail artefact_is_not_plaintext; fi
pass backup_encrypted_snapshot_consistent ",\"artefact\":\"$(basename "$artefact")\",\"bytes\":$(stat -c %s "$artefact")"

# --- 5. write-once replication to two other sites -----------------------------------
BACKUP_SITES="backup=file://$work/site-backup recovery=file://$work/site-recovery" \
  bash "$here/replicate.sh" "$artefact" > "$work/logs/replicate.json"
[[ "$(grep -c '"result":"ok"' "$work/logs/replicate.json")" == 2 ]] || fail replicate_two_sites
pass replicated_to_backup_and_recovery_sites
expect_fail replicate_refuses_overwrite env BACKUP_SITES="backup=file://$work/site-backup" bash "$here/replicate.sh" "$artefact"
copy="$work/site-backup/$(basename "$artefact")"
[[ "$(stat -c %a "$copy")" == 444 ]] || fail site_copy_read_only
pass site_copy_read_only

# --- 6. disaster: the run site is lost ----------------------------------------------
psql_admin "drop database $live_db with (force)"
rm -rf "$work/run"
pass run_site_destroyed ",\"database_dropped\":true,\"staging_removed\":true"

# --- 7. negative controls on the recovery side ---------------------------------------
neg="$work/neg"; mkdir -p "$neg"
cp "$work/site-recovery/"* "$neg/"; chmod u+w "$neg/"*
na="$neg/$(basename "$artefact")"; nm="${na%.dump.age}.manifest.json"
restore() { RESTORE_AGE_IDENTITY="${KEY:-$work/keys/owner-restore.key}" RESTORE_ADMIN_URL="$admin" bash "$here/restore-verify.sh" "$@"; }
printf 'X' | dd of="$na" bs=1 seek=200 conv=notrunc status=none
expect_fail restore_refuses_tampered_ciphertext restore "$na" dr_drill_neg_tamper
cp "$work/site-recovery/$(basename "$artefact")" "$na"; chmod u+w "$na"
KEY="$work/keys/wrong.key" expect_fail restore_refuses_wrong_key restore "$na" dr_drill_neg_wrongkey
sed -i -E '0,/"rows":[0-9]+/s/"rows":([0-9]+)/"rows":999999/' "$nm"
expect_fail restore_detects_manifest_mismatch restore "$na" dr_drill_neg_edited
for d in tamper wrongkey edited; do psql_admin "drop database if exists dr_drill_neg_$d with (force)"; done

# --- 8. recover from the recovery site and prove it --------------------------------
t0=$(date +%s.%N)
restore "$work/site-recovery/$(basename "$artefact")" "$recovered_db" > "$work/logs/restore.json"
grep -q '"result":"match"' "$work/logs/restore.json" || fail restore_from_recovery_site
expect_fail restore_refuses_existing_target restore "$work/site-recovery/$(basename "$artefact")" "$recovered_db"
start_api "$recovered_db"
ready="$(curl -fsS "http://127.0.0.1:$port/ready")"; printf '%s' "$ready" | grep -q '"persistence":"postgres"' || fail recovered_ready
after="$(identity dr-drill-7)"; printf '%s' "$after" | grep -q '"created":false' || fail recovered_data_serves
stop_api
t1=$(date +%s.%N)
rto="$(awk "BEGIN{printf \"%.3f\", $t1-$t0}")"
pass recovered_and_serving ",\"restore\":$(cat "$work/logs/restore.json"),\"rto_seconds_drill\":$rto"

for m in wasla_backup_wasla-core wasla_backup_replica_wasla-core_backup wasla_backup_replica_wasla-core_recovery wasla_restore_drill_wasla-core; do
  grep -Eq '^wasla_[a-z_]+_timestamp_seconds\{service="wasla-core"(,site="[a-z]+")?\} [0-9]+$' "$work/metrics/$m.prom" || fail "textfile_metric_$m"
done
pass alert_metrics_written ",\"files\":4"

psql_admin "drop database if exists $recovered_db with (force)"
psql_admin "drop role if exists wasla_backup" || echo "dr-drill: note: wasla_backup kept (it holds grants in another database on this cluster)" >&2
printf '{"drill":"wasla-core multi-site","postgres":"%s","steps":[%s]}\n' \
  "$(psql_admin 'show server_version')" "$(IFS=,; echo "${steps[*]}")" > "$evidence"
echo "dr-drill: ALL PASS — evidence $evidence"
cat "$evidence"
