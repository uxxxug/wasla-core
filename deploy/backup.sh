#!/usr/bin/env bash
# Nightly logical backup of CORE's database (custom format, restorable with
# pg_restore). Encrypted with age when AGE_RECIPIENT is set — required on a
# real host before the file leaves it. Keeps the newest 14 files locally.
set -euo pipefail
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="/backups/wasla-core-${stamp}.dump"
pg_dump --format=custom --no-owner --file="${out}"
if [[ -n "${AGE_RECIPIENT:-}" ]]; then
  command -v age >/dev/null || { apt-get update -qq && apt-get install -y -qq age >/dev/null; }
  age -r "${AGE_RECIPIENT}" -o "${out}.age" "${out}" && rm -f "${out}"
  out="${out}.age"
fi
sha256sum "${out}" > "${out}.sha256"
ls -1t /backups/wasla-core-*.dump* 2>/dev/null | grep -v sha256 | tail -n +15 | while read -r old; do rm -f "$old" "$old.sha256"; done
echo "{\"component\":\"backup\",\"file\":\"$(basename "$out")\",\"bytes\":$(stat -c %s "$out")}"
