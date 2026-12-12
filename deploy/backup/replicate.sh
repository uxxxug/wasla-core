#!/usr/bin/env bash
# Copy one backup set (ciphertext + .sha256 + manifest) to every configured
# site, write-once, and prove each copy by reading it back (docs/backup-dr.md §5).
#
#   BACKUP_SITES="backup=file:///srv/site-b recovery=rclone:recovery-remote:wasla/core" \
#   deploy/backup/replicate.sh /var/backups/wasla/wasla-core-<stamp>.dump.age
#
# Site URIs:
#   file:///path      a mounted directory (USB/NAS/second disk). Implemented and
#                     exercised by deploy/backup/dr-drill.sh in CI.
#   rclone:<remote>:<path>
#                     any rclone remote (S3-compatible with Object Lock, SFTP to
#                     another site, …). Uses `--immutable` so an existing object
#                     is never replaced, then re-reads the sha256 from the remote.
#                     NOT exercised in CI: no remote exists yet (docs/backup-dr.md §9).
#
# This script never deletes or overwrites anything on a site. Retention on a
# site is the site's own lifecycle rule under a separate (owner) credential, so
# a compromised run site cannot erase its own off-site history.
#
# Exit 0 only when every site holds a verified copy. One JSON line per site.
set -euo pipefail
umask 077

artefact="${1:?usage: replicate.sh <file.dump.age>}"
sites="${BACKUP_SITES:?BACKUP_SITES is required (name=uri ...)}"
[[ "$artefact" == *.dump.age ]] || { echo '{"component":"replicate","result":"refused","reason":"not_an_encrypted_artefact"}'; exit 2; }
sum="$artefact.sha256"
manifest="${artefact%.dump.age}.manifest.json"
for f in "$artefact" "$sum" "$manifest"; do
  [[ -s "$f" ]] || { echo "{\"component\":\"replicate\",\"result\":\"refused\",\"reason\":\"missing_file\",\"file\":\"$(basename "$f")\"}"; exit 2; }
done
expected="$(cut -d' ' -f1 "$sum")"
actual="$(sha256sum "$artefact" | cut -d' ' -f1)"
[[ "$expected" == "$actual" ]] || { echo '{"component":"replicate","result":"refused","reason":"local_checksum_mismatch"}'; exit 1; }
grep -q "\"sha256\":\"$expected\"" "$manifest" || { echo '{"component":"replicate","result":"refused","reason":"manifest_checksum_mismatch"}'; exit 1; }

# Optional node_exporter textfile metric (alerts: deploy/observability/alerts.yml).
textfile_metric() { # file-stem metric labels value
  [[ -n "${BACKUP_METRICS_DIR:-}" && -d "${BACKUP_METRICS_DIR}" ]] || return 0
  local f="$BACKUP_METRICS_DIR/$1.prom"
  printf '# HELP %s Unix time of the last verified success (deploy/backup).\n# TYPE %s gauge\n%s{%s} %s\n' "$2" "$2" "$2" "$3" "$4" > "$f.$$" && chmod 0644 "$f.$$" && mv "$f.$$" "$f"
}
service="$(basename "$artefact" | sed -E 's/-[0-9]{8}T[0-9]{6}Z\.dump\.age$//')"
failures=0
report() {
  echo "{\"component\":\"replicate\",\"site\":\"$1\",\"result\":\"$2\"${3:-}}"
  if [[ "$2" == ok ]]; then
    textfile_metric "wasla_backup_replica_${service}_$1" wasla_backup_replica_last_success_timestamp_seconds "service=\"$service\",site=\"$1\"" "$(date +%s)"
  else
    failures=$((failures + 1))
  fi
}

for entry in $sites; do
  name="${entry%%=*}"; uri="${entry#*=}"
  [[ "$name" =~ ^[a-z][a-z0-9-]*$ && "$uri" != "$entry" ]] || { report "${name:-?}" refused ',"reason":"malformed_site_entry"'; continue; }
  case "$uri" in
    file://*)
      target="${uri#file://}"
      if [[ ! -d "$target" ]]; then report "$name" failed ',"reason":"site_directory_missing"'; continue; fi
      clash=0
      for f in "$artefact" "$sum" "$manifest"; do [[ -e "$target/$(basename "$f")" ]] && clash=1; done
      if (( clash )); then report "$name" refused ',"reason":"already_exists_write_once"'; continue; fi
      ok=1
      for f in "$artefact" "$sum" "$manifest"; do
        part="$target/.$(basename "$f").part"
        cp -- "$f" "$part" && chmod 0444 "$part" && mv -n -- "$part" "$target/$(basename "$f")" || ok=0
      done
      remote="$(sha256sum "$target/$(basename "$artefact")" 2>/dev/null | cut -d' ' -f1 || true)"
      if (( ok )) && [[ "$remote" == "$expected" ]]; then
        report "$name" ok ",\"uri\":\"file\",\"sha256\":\"$remote\""
      else
        report "$name" failed ',"reason":"read_back_mismatch"'
      fi
      ;;
    rclone:*)
      remote_path="${uri#rclone:}"
      command -v rclone >/dev/null || { report "$name" failed ',"reason":"rclone_not_installed"'; continue; }
      ok=1
      for f in "$artefact" "$sum" "$manifest"; do
        rclone copyto --immutable --no-traverse "$f" "$remote_path/$(basename "$f")" || ok=0
      done
      remote="$(rclone hashsum sha256 "$remote_path/$(basename "$artefact")" 2>/dev/null | cut -d' ' -f1 || true)"
      if [[ -z "$remote" ]]; then # backends without server-side sha256: download and hash
        remote="$(rclone cat "$remote_path/$(basename "$artefact")" | sha256sum | cut -d' ' -f1 || true)"
      fi
      if (( ok )) && [[ "$remote" == "$expected" ]]; then
        report "$name" ok ",\"uri\":\"rclone\",\"sha256\":\"$remote\""
      else
        report "$name" failed ',"reason":"copy_or_read_back_failed"'
      fi
      ;;
    *) report "$name" refused ',"reason":"unsupported_uri_scheme"' ;;
  esac
done
(( failures == 0 ))
