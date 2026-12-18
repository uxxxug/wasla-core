#!/usr/bin/env bash
# deploy/stack/up.sh — the cross-repository integration stack (docs/integration-matrix.md §3).
#
# Boots REAL services from their own checkouts, each with its own database and
# its own credentials, wired the way the hosting package wires them:
#
#   CORE    migrate (db/migrations) · API (dist/server.js) · relay (dist/relay.js)
#   Trust   migrate (scripts/db-migrate.mjs) · API (dist/http/main.js), NODE_ENV=production
#   Tools   control plane (dist/server.js), NODE_ENV=production, CORE_URL https
#   edge    deploy/stack/tls-edge.mjs: TLS in front of CORE and Trust with a CA
#           minted here, so CORE's https-only event delivery and Tools' https-only
#           CORE_URL are kept, not bypassed (production: Caddy, deploy/Caddyfile)
#
# Every credential is minted here, by the owning service's own bootstrap, and
# nowhere else: no token exists before this script runs, and none is printed.
# Service-to-service authentication is the production one — CORE service
# credentials (bearer), HMAC-signed event delivery (CORE_EVENT_SIGNING_SECRET),
# Tools' admin token — not a test shortcut.
#
# MARKET and MOVE PRO are not booted here: MARKET's real-CORE integration is
# the `consumer-market` CI job; MOVE PRO runs on bun + Supabase (see §3).
#
# Required: TRUST_DIR, TOOLS_DIR (built checkouts), PG_ADMIN_URL
#   (postgres://user[:pass]@127.0.0.1:port — no database part; loopback only).
# Optional: CORE_DIR (default: this checkout), STACK_WORK (default .stack/).
# Output: $STACK_WORK/env (mode 600) for contract-checks.mjs; logs in $STACK_WORK/logs.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CORE_DIR="${CORE_DIR:-$(cd "$HERE/../.." && pwd)}"
: "${TRUST_DIR:?TRUST_DIR is required (a built wasla-trust checkout)}"
: "${TOOLS_DIR:?TOOLS_DIR is required (a built wasla-tools checkout)}"
: "${PG_ADMIN_URL:?PG_ADMIN_URL is required (postgres://user:pass@127.0.0.1:5432)}"
WORK="${STACK_WORK:-$CORE_DIR/.stack}"
CORE_PORT="${STACK_CORE_PORT:-18190}"
TRUST_PORT="${STACK_TRUST_PORT:-18191}"
TOOLS_PORT="${STACK_TOOLS_PORT:-18195}"
CORE_TLS_PORT="${STACK_CORE_TLS_PORT:-18543}"
TRUST_TLS_PORT="${STACK_TRUST_TLS_PORT:-18544}"
umask 077
mkdir -p "$WORK/logs" "$WORK/tls" "$WORK/tools-state"

host="$(printf '%s' "$PG_ADMIN_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^:/]+).*#\2#')"
case "$host" in
  127.0.0.1|localhost) ;;
  *) echo "stack: refusing non-loopback database host '$host'" >&2; exit 2 ;;
esac

log() { printf 'stack: %s\n' "$*"; }
psql_admin() { PGOPTIONS="-c client_min_messages=warning" psql "$PG_ADMIN_URL/postgres" -v ON_ERROR_STOP=1 -qAtc "$1"; }
json_field() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(v===undefined){process.exit(3)}process.stdout.write(String(v))})' "$1"; }
start() { # name, dir, logfile, cmd... (env passed by the caller through `env`)
  local name="$1"; shift
  ( "$@" >"$WORK/logs/$name.log" 2>&1 & echo $! >"$WORK/$name.pid" )
}
wait_http() { # name, url, [curl args]
  local name="$1" url="$2"; shift 2
  for _ in $(seq 1 120); do
    if curl -fsS -o /dev/null "$@" "$url" 2>/dev/null; then return 0; fi
    sleep 0.5
  done
  echo "stack: $name did not answer $url" >&2
  tail -n 40 "$WORK/logs/$name.log" >&2 || true
  return 1
}

for db in stack_core stack_trust; do
  psql_admin "DROP DATABASE IF EXISTS $db WITH (FORCE)"
  psql_admin "CREATE DATABASE $db"
done
CORE_DB="$PG_ADMIN_URL/stack_core"
TRUST_DB="$PG_ADMIN_URL/stack_trust"

log "CORE migrations ($(git -C "$CORE_DIR" rev-parse --short HEAD))"
( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node scripts/db-migrate.mjs up ) >"$WORK/logs/core-migrate.log"
log "Trust migrations ($(git -C "$TRUST_DIR" rev-parse --short HEAD))"
( cd "$TRUST_DIR" && DATABASE_URL="$TRUST_DB" node scripts/db-migrate.mjs up ) >"$WORK/logs/trust-migrate.log"

# ── credentials, minted by CORE's own bootstrap (docs/hosting-readiness.md) ──────
ORG="$(cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/organization-main.js --key wasla-stack --name "Wasla integration stack" --country SA | json_field organization_id)"
credential() {
  ( cd "$CORE_DIR" && DATABASE_URL="$CORE_DB" node dist/platform/bootstrap/main.js --service-name "$1" --organization "$ORG" --roles "$2" ) | json_field access_token
}
OPERATOR_TOKEN="$(credential stack-operator platform_admin)"
MARKET_TOKEN="$(credential wasla-market service)"
TRUST_TOKEN="$(credential wasla-trust service)"
MOVE_TOKEN="$(credential wasla-move service)"
TOOLS_ADMIN_TOKEN="$(openssl rand -hex 24)"
EVENT_SECRET="$(openssl rand -hex 32)"
QR_SECRET="$(openssl rand -hex 32)"

# ── TLS: a throw-away CA and a loopback leaf; private keys never leave $WORK ────
TLS="$WORK/tls"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=wasla-stack-ci-ca" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign" \
  -keyout "$TLS/ca.key" -out "$TLS/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=127.0.0.1" -keyout "$TLS/edge.key" -out "$TLS/edge.csr" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n' >"$TLS/ext"
openssl x509 -req -in "$TLS/edge.csr" -CA "$TLS/ca.pem" -CAkey "$TLS/ca.key" -CAcreateserial -days 1 \
  -extfile "$TLS/ext" -out "$TLS/edge.pem" 2>/dev/null
rm -f "$TLS/ca.key" "$TLS/edge.csr" # nobody can mint another certificate under this CA

start edge env EDGE_CERT="$TLS/edge.pem" EDGE_KEY="$TLS/edge.key" \
  EDGE_ROUTES="$CORE_TLS_PORT=127.0.0.1:$CORE_PORT,$TRUST_TLS_PORT=127.0.0.1:$TRUST_PORT" \
  node "$HERE/tls-edge.mjs"

# ── CORE ───────────────────────────────────────────────────────────────────────
start core-api env -C "$CORE_DIR" NODE_ENV=production DATABASE_URL="$CORE_DB" PORT="$CORE_PORT" node dist/server.js
wait_http core-api "http://127.0.0.1:$CORE_PORT/health"
wait_http edge "https://127.0.0.1:$CORE_TLS_PORT/health" --cacert "$TLS/ca.pem"

# ── Trust: production mode, own database, its OWN sessions (TRUST_AUTH_MODE=native,
#    owner decision: no shared sessions). No CORE_BASE_URL: Trust does not verify
#    CORE sessions; it meets CORE only through account links and signed events.
start trust env -C "$TRUST_DIR" NODE_ENV=production DATABASE_URL="$TRUST_DB" HOST=127.0.0.1 PORT="$TRUST_PORT" \
  TRUST_AUTH_MODE=native CORE_EVENT_SIGNING_SECRET="$EVENT_SECRET" WASLA_QR_SECRET="$QR_SECRET" node dist/http/main.js
wait_http trust "http://127.0.0.1:$TRUST_PORT/health"
wait_http edge "https://127.0.0.1:$TRUST_TLS_PORT/health" --cacert "$TLS/ca.pem"

# ── CORE → Trust subscription, registered through CORE's own API ───────────────
sub_body="$(node -e 'process.stdout.write(JSON.stringify({subscriber:"wasla-trust",event_type:"core.identity.verified",endpoint_url:process.argv[1],signing_secret:process.argv[2]}))' \
  "https://127.0.0.1:$TRUST_TLS_PORT/v1/events/core" "$EVENT_SECRET")"
sub_status="$(curl -sS -o "$WORK/logs/subscription.json" -w '%{http_code}' -X POST "http://127.0.0.1:$CORE_PORT/v1/event-subscriptions" \
  -H "authorization: Bearer $OPERATOR_TOKEN" -H "content-type: application/json" -H "x-correlation-id: stack-subscribe" \
  --data-binary @- <<<"$sub_body")"
unset sub_body
[ "$sub_status" = "201" ] || { echo "stack: CORE refused the event subscription (HTTP $sub_status)" >&2; exit 1; }
SUBSCRIPTION_ID="$(json_field subscription_id <"$WORK/logs/subscription.json")"

start core-relay env -C "$CORE_DIR" NODE_ENV=production DATABASE_URL="$CORE_DB" NODE_EXTRA_CA_CERTS="$TLS/ca.pem" \
  OUTBOX_RELAY_INTERVAL_MS=200 EVENT_DELIVERY_INTERVAL_MS=200 INBOUND_DISPATCH_INTERVAL_MS=1000 NOTIFICATION_DISPATCH_INTERVAL_MS=1000 \
  node dist/relay.js
for _ in $(seq 1 40); do grep -q '"relay started"' "$WORK/logs/core-relay.log" 2>/dev/null && relay=1 && break; sleep 0.25; done
[ -n "${relay:-}" ] || { echo "stack: CORE relay did not start" >&2; tail -n 40 "$WORK/logs/core-relay.log" >&2; exit 1; }

# ── Tools control plane: production, runs bound to a CORE principal over https ─
# Evidence store (Tools docs/EVIDENCE_STORAGE.md, Tools #33): production refuses to
# start without its two destinations (a WASLA host directory and an S3 Object Lock
# WORM bucket) unless the opt-out is explicit. This stack has no WORM bucket, so it
# opts out explicitly; Tools reports the opt-out in /v1/capabilities, and the stack
# checks that below. It is a CI posture, not a hosting one.
start tools env -C "$TOOLS_DIR" NODE_ENV=production PORT="$TOOLS_PORT" TOOL_PLANE_TOKEN="$TOOLS_ADMIN_TOKEN" \
  CORE_URL="https://127.0.0.1:$CORE_TLS_PORT" NODE_EXTRA_CA_CERTS="$TLS/ca.pem" STATE_DIR="$WORK/tools-state" \
  WASLA_EVIDENCE_STORE=off \
  node dist/server.js
wait_http tools "http://127.0.0.1:$TOOLS_PORT/healthz"
# The opt-out must be visible, not silent (Tools reports it; older Tools without the
# evidence store omit the field and are accepted).
caps="$(curl -fsS -H "authorization: Bearer $TOOLS_ADMIN_TOKEN" "http://127.0.0.1:$TOOLS_PORT/v1/capabilities")"
if printf '%s' "$caps" | jq -e 'has("evidenceStore")' >/dev/null; then
  printf '%s' "$caps" | jq -e '.evidenceStore == {"configured": false, "optedOut": true}' >/dev/null \
    || { echo "stack: Tools did not report the evidence-store opt-out: $(printf '%s' "$caps" | jq -c .evidenceStore)" >&2; exit 1; }
fi

ENV_FILE="$WORK/env"
{
  echo "STACK_CORE_URL=http://127.0.0.1:$CORE_PORT"
  echo "STACK_CORE_TLS_URL=https://127.0.0.1:$CORE_TLS_PORT"
  echo "STACK_TRUST_URL=https://127.0.0.1:$TRUST_TLS_PORT"
  echo "STACK_TOOLS_URL=http://127.0.0.1:$TOOLS_PORT"
  echo "STACK_CA=$TLS/ca.pem"
  echo "STACK_CORE_DB=$CORE_DB"
  echo "STACK_TRUST_DB=$TRUST_DB"
  echo "STACK_ORG=$ORG"
  echo "STACK_OPERATOR_TOKEN=$OPERATOR_TOKEN"
  echo "STACK_MARKET_TOKEN=$MARKET_TOKEN"
  echo "STACK_TRUST_TOKEN=$TRUST_TOKEN"
  echo "STACK_MOVE_TOKEN=$MOVE_TOKEN"
  echo "STACK_TOOLS_ADMIN_TOKEN=$TOOLS_ADMIN_TOKEN"
  echo "STACK_SUBSCRIPTION_ID=$SUBSCRIPTION_ID"
  echo "STACK_TOOLS_DIR=$TOOLS_DIR"
  echo "STACK_WORK=$WORK"
  echo "STACK_CORE_SHA=$(git -C "$CORE_DIR" rev-parse HEAD)"
  echo "STACK_TRUST_SHA=$(git -C "$TRUST_DIR" rev-parse HEAD)"
  echo "STACK_TOOLS_SHA=$(git -C "$TOOLS_DIR" rev-parse HEAD)"
} >"$ENV_FILE"
chmod 600 "$ENV_FILE"
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  for v in "$OPERATOR_TOKEN" "$MARKET_TOKEN" "$TRUST_TOKEN" "$MOVE_TOKEN" "$TOOLS_ADMIN_TOKEN" "$EVENT_SECRET" "$QR_SECRET"; do echo "::add-mask::$v"; done
fi
log "ready · CORE $(git -C "$CORE_DIR" rev-parse --short HEAD) · Trust $(git -C "$TRUST_DIR" rev-parse --short HEAD) · Tools $(git -C "$TOOLS_DIR" rev-parse --short HEAD) · env in $ENV_FILE"
