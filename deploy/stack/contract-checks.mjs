#!/usr/bin/env node
/**
 * deploy/stack/contract-checks.mjs — cross-repository contract checks against
 * the REAL services booted by deploy/stack/up.sh (docs/integration-matrix.md §3).
 *
 *   node deploy/stack/contract-checks.mjs <STACK_WORK>/env
 *
 * Every check talks to a running process over the network (or reads the
 * owning service's own database to see the durable effect); nothing is mocked.
 * Writes <STACK_WORK>/evidence.json and exits non-zero when any check fails.
 * Findings (`observed`) are facts recorded for the owners, not pass/fail gates.
 * No token is printed.
 */
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import pg from "pg";

const envFile = process.argv[2];
if (!envFile) throw new Error("usage: contract-checks.mjs <STACK_WORK>/env");
const E = Object.fromEntries(
  readFileSync(envFile, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
);
// The stack's CA must be trusted from process start (Node reads NODE_EXTRA_CA_CERTS once): re-run under it.
if (process.env.NODE_EXTRA_CA_CERTS !== E.STACK_CA) {
  const again = spawnSync(process.execPath, process.argv.slice(1), { stdio: "inherit", env: { ...process.env, NODE_EXTRA_CA_CERTS: E.STACK_CA } });
  process.exit(again.status ?? 1);
}
for (const host of [E.STACK_CORE_DB, E.STACK_TRUST_DB]) {
  if (!/@(127\.0\.0\.1|localhost)[:/]/.test(host)) throw new Error("contract-checks: refusing a non-loopback database");
}

const results = [];
const observed = [];
let failed = 0;
async function check(id, contract, parties, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ id, contract, parties, result: "PASS", ms: Date.now() - started, ...(detail ? { detail } : {}) });
    process.stdout.write(`  ✓ ${id}\n`);
  } catch (error) {
    failed += 1;
    results.push({ id, contract, parties, result: "FAIL", ms: Date.now() - started, error: String(error?.message ?? error) });
    process.stdout.write(`  ✗ ${id}: ${error?.message ?? error}\n`);
  }
}
function expect(cond, message) {
  if (!cond) throw new Error(message);
}
async function call(base, path, { method = "GET", token, body, headers = {} } = {}) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      "x-correlation-id": `stack-${randomUUID()}`,
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: res.status, body: json };
}
const core = (path, opts) => call(E.STACK_CORE_URL, path, opts);
const until = async (what, fn, ms = 20000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
};

const coreDb = new pg.Pool({ connectionString: E.STACK_CORE_DB, max: 2 });
const trustDb = new pg.Pool({ connectionString: E.STACK_TRUST_DB, max: 2 });
const VERIFIED = new Date(Date.now() - 60_000).toISOString();
const run = randomUUID().slice(0, 8); // every run uses fresh accounts: re-running against the same stack stays meaningful
const channel = `stack-tg-${run}`;
const link = (token, accountId, extra = {}) =>
  core("/v1/account-links", { method: "POST", token, body: { account_id: `${accountId}-${run}`, channel_type: "telegram", external_id: channel, verified_at: VERIFIED, ...extra } });
let linkedIdentity;
let person; // a CORE identity created anonymously, with its own CORE session
let trustNativeToken;

console.log(`stack contract checks · CORE ${E.STACK_CORE_SHA.slice(0, 7)} · Trust ${E.STACK_TRUST_SHA.slice(0, 7)} · Tools ${E.STACK_TOOLS_SHA.slice(0, 7)}`);

// ── operations probes ───────────────────────────────────────────────────────────
await check("core.ready.postgres", "GET /ready", ["wasla-core"], async () => {
  const r = await core("/ready");
  expect(r.status === 200 && r.body.persistence === "postgres", `ready=${r.status} ${JSON.stringify(r.body)}`);
  return r.body;
});
await check("core.health.over-tls", "GET /health", ["wasla-core", "edge"], async () => {
  const r = await call(E.STACK_CORE_TLS_URL, "/health");
  expect(r.status === 200, `status ${r.status}`);
});
await check("trust.health.over-tls", "GET /health (Trust)", ["wasla-trust", "edge"], async () => {
  const r = await call(E.STACK_TRUST_URL, "/health");
  expect(r.status === 200, `status ${r.status}`);
});
await check("tools.healthz", "GET /healthz (Tools)", ["wasla-tools"], async () => {
  const r = await call(E.STACK_TOOLS_URL, "/healthz");
  expect(r.status === 200 && r.body.ok === true, `status ${r.status}`);
});

// ── service credentials ─────────────────────────────────────────────────────────
await check("core.unauthenticated.refused", "POST /v1/account-links", ["wasla-core"], async () => {
  const none = await core("/v1/account-links", { method: "POST", body: { account_id: "x", channel_type: "telegram", external_id: "x", verified_at: VERIFIED } });
  const forged = await core("/v1/account-links/x", { token: "not-a-core-credential" });
  expect(none.status === 401, `no credential → ${none.status}`);
  expect(forged.status === 401, `forged credential → ${forged.status}`);
});

// ── account links: CORE is the link layer, each product keeps its own account ──
await check("account-links.trust.link", "POST /v1/account-links", ["wasla-core", "wasla-trust"], async () => {
  const r = await link(E.STACK_TRUST_TOKEN, "trust-acct-1");
  expect(r.status === 201, `status ${r.status} ${JSON.stringify(r.body)}`);
  expect(r.body.system === "wasla-trust", `system derived from the credential, got ${r.body.system}`);
  expect(!("basis_external_id" in r.body), "the channel identifier must not be echoed");
  linkedIdentity = r.body.identity_id;
});
await check("account-links.market.same-person", "POST /v1/account-links", ["wasla-core", "wasla-market"], async () => {
  const r = await link(E.STACK_MARKET_TOKEN, "mkt-acct-1");
  expect(r.status === 201, `status ${r.status}`);
  expect(r.body.system === "wasla-market" && r.body.identity_created === false, JSON.stringify(r.body));
  expect(r.body.identity_id === linkedIdentity, "the exact verified channel must join to the same CORE identity");
});
await check("account-links.move.same-person", "POST /v1/account-links", ["wasla-core", "wasla-move-pro"], async () => {
  const r = await link(E.STACK_MOVE_TOKEN, "drv-1");
  expect(r.status === 201 && r.body.system === "wasla-move" && r.body.identity_id === linkedIdentity, JSON.stringify(r.body));
});
await check("account-links.repeat.idempotent", "POST /v1/account-links", ["wasla-core", "wasla-trust"], async () => {
  const r = await link(E.STACK_TRUST_TOKEN, "trust-acct-1");
  expect(r.status === 200 && r.body.created === false && r.body.identity_id === linkedIdentity, `status ${r.status}`);
});
await check("account-links.no-merge.409", "POST /v1/account-links", ["wasla-core", "wasla-market"], async () => {
  const r = await link(E.STACK_MARKET_TOKEN, "mkt-acct-2");
  expect(r.status === 409, `a second account of the same person in one product must be 409, got ${r.status}`);
});
await check("account-links.system-from-credential", "POST /v1/account-links", ["wasla-core", "wasla-market"], async () => {
  const r = await link(E.STACK_MARKET_TOKEN, "mkt-acct-3", { system: "wasla-trust" });
  expect(r.status === 400, `a body naming a system must be refused, got ${r.status}`);
});
await check("account-links.non-product-refused", "POST /v1/account-links", ["wasla-core"], async () => {
  const r = await link(E.STACK_OPERATOR_TOKEN, "op-1");
  expect(r.status >= 400 && r.status < 500 && r.status !== 401, `a credential CORE does not link for must be refused, got ${r.status}`);
  return { status: r.status };
});
await check("account-links.read", "GET /v1/account-links/{account_id}", ["wasla-core", "wasla-market"], async () => {
  const r = await core(`/v1/account-links/mkt-acct-1-${run}`, { token: E.STACK_MARKET_TOKEN });
  expect(r.status === 200 && r.body.identity_id === linkedIdentity, `status ${r.status}`);
  const other = await core(`/v1/account-links/trust-acct-1-${run}`, { token: E.STACK_MARKET_TOKEN });
  expect(other.status === 404, `a product must not read another product's link by its account id, got ${other.status}`);
});

// ── geography and reputation: central, read through CORE ──────────────────────
await check("geography.countries", "GET /v1/geography/countries", ["wasla-core"], async () => {
  const r = await core("/v1/geography/countries", { token: E.STACK_OPERATOR_TOKEN });
  expect(r.status === 200 && Array.isArray(r.body.countries), `status ${r.status}`);
  const svc = await core("/v1/geography/countries", { token: E.STACK_MARKET_TOKEN });
  expect(svc.status === 403, `a service credential lacks organization.read, got ${svc.status}`);
  return { countries: r.body.countries.length };
});
await check("reputation.read", "GET /v1/reputation/{subject_type}/{subject_id}", ["wasla-core"], async () => {
  const path = `/v1/reputation/identity/${linkedIdentity}?organization_id=${E.STACK_ORG}`;
  const r = await core(path, { token: E.STACK_OPERATOR_TOKEN });
  expect(r.status === 200, `status ${r.status} ${JSON.stringify(r.body)}`);
  const svc = await core(path, { token: E.STACK_MARKET_TOKEN });
  expect(svc.status === 403, `a service credential lacks reputation.read, got ${svc.status}`);
});

// ── outbox → relay → signed https delivery → Trust inbox ────────────────────────
await check("events.core.identity.verified→trust", "core.identity.verified.v1", ["wasla-core", "wasla-trust"], async () => {
  const reg = await core("/v1/identities", { method: "POST", body: { channel_type: "telegram", external_id: `stack-ev-${randomUUID()}`, display_name: "Stack" } });
  expect(reg.status === 201, `identity status ${reg.status}`);
  const identityId = String(reg.body.identity_id).toLowerCase();
  person = { identityId, principalId: String(reg.body.principal_id).toLowerCase() };
  const eventId = await until("CORE outbox row", async () => {
    const { rows } = await coreDb.query("select event_id::text from outbox where event_type = 'core.identity.verified' and entity_id = $1", [identityId]);
    return rows[0]?.event_id;
  });
  const delivered = await until("CORE delivery", async () => {
    const { rows } = await coreDb.query(
      "select status, attempts, last_status from event_delivery where event_id = $1::uuid and subscription_id = $2",
      [eventId, E.STACK_SUBSCRIPTION_ID],
    );
    return rows[0]?.status === "delivered" ? rows[0] : undefined;
  });
  expect(delivered.last_status === 200, `last_status ${delivered.last_status}`);
  const { rows } = await trustDb.query(
    `select v.status, e.outcome from trust_identity_verification v join trust_inbound_event e on e.event_id = v.source_event_id
      where v.identity_id = $1::uuid`,
    [identityId],
  );
  expect(rows.length === 1 && rows[0].status === "verified" && rows[0].outcome === "applied", JSON.stringify(rows));
  return { attempts: delivered.attempts };
});
await check("events.unsigned.refused-by-trust", "POST /v1/events/core (Trust)", ["wasla-trust"], async () => {
  const r = await call(E.STACK_TRUST_URL, "/v1/events/core", {
    method: "POST",
    body: { event_id: randomUUID(), event_type: "core.identity.verified" },
    headers: { "x-wasla-signature": `sha256=${"0".repeat(64)}`, "x-wasla-event-id": randomUUID() },
  });
  expect(r.status === 401 || r.status === 400, `a forged delivery must be refused, got ${r.status}`);
  return { status: r.status, code: r.body.code };
});

// ── no shared sessions ─────────────────────────────────────────────────────────
let coreSession;
await check("sessions.core-session-issued", "POST /v1/sessions", ["wasla-core"], async () => {
  const r = await core("/v1/sessions", { method: "POST", token: E.STACK_OPERATOR_TOKEN, body: { principal_id: person.principalId, channel_type: "telegram" } });
  expect(r.status === 201 && typeof r.body.access_token === "string", `status ${r.status}`);
  coreSession = r.body.access_token;
});
await check("sessions.trust-native-not-accepted-by-core", "GET /v1/sessions/current", ["wasla-core", "wasla-trust"], async () => {
  const reg = await call(E.STACK_TRUST_URL, "/v1/auth/register", { method: "POST", body: { email: `stack-${randomUUID().slice(0, 8)}@example.invalid`, password: `pw-${randomUUID()}` } });
  expect(reg.status === 201, `Trust register status ${reg.status} ${JSON.stringify(reg.body)}`);
  trustNativeToken = reg.body.access_token ?? reg.body.token ?? reg.body.session?.token;
  expect(typeof trustNativeToken === "string", `no token in Trust's grant (keys: ${Object.keys(reg.body)})`);
  const own = await call(E.STACK_TRUST_URL, "/v1/auth/session", { token: trustNativeToken });
  expect(own.status === 200, `Trust must accept its own session, got ${own.status}`);
  const atCore = await core("/v1/sessions/current", { token: trustNativeToken });
  expect(atCore.status === 401, `CORE must not accept a Trust session, got ${atCore.status}`);
});
await check("sessions.core-not-accepted-by-trust-native", "GET /v1/auth/session (Trust)", ["wasla-core", "wasla-trust"], async () => {
  const r = await call(E.STACK_TRUST_URL, "/v1/auth/session", { token: coreSession });
  expect(r.status === 401, `Trust's native session endpoint must not accept a CORE session, got ${r.status}`);
});
await check("sessions.trust-own-session-authenticates-trust", "GET /v1/network/overview (Trust)", ["wasla-trust"], async () => {
  const r = await call(E.STACK_TRUST_URL, "/v1/network/overview", { token: trustNativeToken });
  expect(r.status === 200, `Trust's product API must accept Trust's own session (TRUST_AUTH_MODE=native), got ${r.status}`);
});
await check("sessions.core-session-not-accepted-by-trust-api", "GET /v1/network/overview (Trust)", ["wasla-core", "wasla-trust"], async () => {
  const r = await call(E.STACK_TRUST_URL, "/v1/network/overview", { token: coreSession });
  expect(r.status === 401, `Trust's product API must not accept a CORE session (no shared sessions), got ${r.status}`);
});

// ── Tools: runs bound to a CORE principal, fail closed ─────────────────────────
await check("tools.admin-token-required", "POST /v1/plans/{id}/runs (Tools)", ["wasla-tools"], async () => {
  const r = await call(E.STACK_TOOLS_URL, "/v1/plans/none/runs", { method: "POST", body: {} });
  expect(r.status === 401, `no admin token → ${r.status}`);
});
await check("tools.run-needs-core-session", "POST /v1/plans/{id}/runs (Tools) → GET /v1/sessions/current", ["wasla-tools", "wasla-core"], async () => {
  const none = await call(E.STACK_TOOLS_URL, "/v1/plans/none/runs", { method: "POST", token: E.STACK_TOOLS_ADMIN_TOKEN, body: {} });
  expect(none.status === 401 && none.body.error === "CORE_SESSION_REQUIRED", `no session → ${none.status} ${none.body.error}`);
  const foreign = await call(E.STACK_TOOLS_URL, "/v1/plans/none/runs", {
    method: "POST", token: E.STACK_TOOLS_ADMIN_TOKEN, body: {}, headers: { "x-wasla-core-session": `Bearer ${trustNativeToken}` },
  });
  expect(foreign.status === 401 && foreign.body.error === "CORE_SESSION_REJECTED", `Trust session → ${foreign.status} ${foreign.body.error}`);
  const real = await call(E.STACK_TOOLS_URL, "/v1/plans/none/runs", {
    method: "POST", token: E.STACK_TOOLS_ADMIN_TOKEN, body: {}, headers: { "x-wasla-core-session": `Bearer ${coreSession}` },
  });
  // CORE accepted the session over https, so the run gets past identity. The stack person holds no
  // role, so CORE's tool-permission check (POST /v1/tools/access/check, ADR 0033) must then refuse
  // `tools.execute` — the Tool Plane fails closed before it ever looks the plan up.
  expect(![401, 503].includes(real.status) && !String(real.body.error).startsWith("CORE_SESSION"), `CORE session → ${real.status} ${real.body.error}`);
  expect(real.status === 403 && real.body.error === "CORE_PERMISSION_MISSING" && /tools\.execute/.test(String(real.body.message)),
    `expected CORE to refuse tools.execute to a role-less person, got ${real.status} ${real.body.error} ${real.body.message}`);
  return { core_session: real.status, code: real.body.error, message: real.body.message };
});
await check("tools.runner.fail-closed", "Tools runner start-up", ["wasla-tools"], async () => {
  const dir = mkdtempSync(join(tmpdir(), "stack-runner-"));
  writeFileSync(join(dir, "commands.json"), "{}");
  const base = { PATH: process.env.PATH, NODE_ENV: "production", RUNNER_TOKEN: randomUUID(), RUNNER_COMMANDS_FILE: join(dir, "commands.json"), RUNNER_PORT: "0" };
  const main = join(E.STACK_TOOLS_DIR, "dist/runner/main.js");
  const forced = spawnSync(process.execPath, [main], { env: { ...base, RUNNER_ALLOW_UNISOLATED: "1" }, encoding: "utf8", timeout: 15000 });
  expect(forced.status !== 0 && /RUNNER_ALLOW_UNISOLATED is refused in production/.test(forced.stderr), `unisolated override in production: exit ${forced.status}`);
  const sandbox = ["/usr/bin/bwrap", "/usr/bin/prlimit", "/usr/bin/taskset"].every((p) => existsSync(p));
  if (!sandbox) {
    const plain = spawnSync(process.execPath, [main], { env: base, encoding: "utf8", timeout: 15000 });
    expect(plain.status !== 0 && /refusing to start an unisolated runner/.test(plain.stderr), `no sandbox: exit ${plain.status} ${plain.stderr.slice(0, 200)}`);
    return { sandbox_tools_present: false, refused: true };
  }
  // A host with the sandbox tools: the runner must either refuse (e.g. no delegated cgroup v2) or come up
  // sandboxed — never unisolated.
  const probe = spawnSync(process.execPath, [main], { env: base, encoding: "utf8", timeout: 10000, killSignal: "SIGTERM" });
  const out = `${probe.stdout}${probe.stderr}`;
  expect(!/"mode":"unisolated"/.test(out), "runner started unisolated in production");
  if (probe.error === undefined && probe.status !== 0) {
    const reason = (out.match(/Error: ([^\n]+)/) ?? [])[1] ?? "exit non-zero";
    return { sandbox_tools_present: true, refused: true, reason };
  }
  expect(/"mode":"sandbox"/.test(out), `runner neither refused nor reported sandbox mode: ${out.slice(0, 200)}`);
  return { sandbox_tools_present: true, refused: false, mode: "sandbox" };
});

await coreDb.end();
await trustDb.end();
const evidence = {
  format: "wasla-stack-evidence/1",
  at: new Date().toISOString(),
  heads: { "wasla-core": E.STACK_CORE_SHA, "wasla-trust": E.STACK_TRUST_SHA, "wasla-tools": E.STACK_TOOLS_SHA },
  not_in_stack: {
    "wasla-market": "NOT VERIFIED here — real-CORE consumer checks run in CORE's consumer-market CI job",
    "wasla-move-pro": "NOT VERIFIED here — bun + Supabase runtime; no CORE-side integration job yet",
  },
  passed: results.filter((r) => r.result === "PASS").length,
  failed,
  results,
  observed,
};
writeFileSync(join(E.STACK_WORK, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
console.log(`stack contract checks: ${evidence.passed} passed, ${failed} failed · findings: ${observed.length} · evidence ${join(E.STACK_WORK, "evidence.json")}`);
for (const o of observed) console.log(`  · finding ${o.id}: ${o.fact}`);
process.exit(failed === 0 ? 0 : 1);
