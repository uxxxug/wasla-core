#!/usr/bin/env bash
# deploy/stack/down.sh — stop the integration stack and drop its databases.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="${STACK_WORK:-$(cd "$HERE/../.." && pwd)/.stack}"
for f in "$WORK"/*.pid; do
  [ -f "$f" ] || continue
  kill "$(cat "$f")" 2>/dev/null || true
  rm -f "$f"
done
if [ -n "${PG_ADMIN_URL:-}" ]; then
  for db in stack_core stack_trust; do
    PGOPTIONS="-c client_min_messages=warning" psql "$PG_ADMIN_URL/postgres" -qAtc "DROP DATABASE IF EXISTS $db WITH (FORCE)" || true
  done
fi
echo "stack: down"
