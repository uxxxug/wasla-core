#!/usr/bin/env node
/**
 * Cross-repository contract registry gate (docs/governance/CONTRACT_REGISTRY.md).
 *
 * The registry is `contracts/registry.json`; the human table in
 * CONTRACT_REGISTRY.md §2 is GENERATED from it (between the
 * `registry:begin`/`registry:end` markers), so the document cannot drift
 * behind the data.
 *
 * Local mode (always; part of `npm run check:contracts`):
 *   L1. every published contract (event schema, notification schema, tool
 *       schema, OpenAPI operation) has exactly one registry entry, and every
 *       entry names a contract that exists;
 *   L2. every entry is well formed (owner, version, roles, statuses);
 *   L3. the generated table in CONTRACT_REGISTRY.md is up to date.
 *
 * Cross-repository mode (`--repos <dir>` holding checkouts named
 * wasla-market, wasla-move-pro, wasla-trust, wasla-tools):
 *   X1. every evidence/test path listed for a repository exists and still
 *       references the contract (a stale "implemented" claim fails);
 *   X2. every reference to a contract in a repository's source that the
 *       registry does not declare (or explicitly ignore with a reason) fails:
 *       a new consumer cannot appear without the owner knowing;
 *   X3. vendored copies of Core contracts (Move Pro docs/contracts/core,
 *       Tools schemas/) are byte-identical to this Core tree;
 *   X4. each repository's pinned Core commit (the Core version it was tested
 *       against) is on Core history, and no contract it participates in has
 *       changed in Core since that commit.
 *
 * Retired surfaces (`retired` in the registry; scripts/lib/contract-retire.mjs):
 *   R0. every entry is well formed and names no contract still in contracts[];
 *   R1. (with --base or --repos) every entry is proven against Core history: the
 *       surface existed at its `since` commit and is gone at HEAD;
 *   R2. (with --repos) no consumer checkout references a retired surface — no
 *       waiver, no ignoreReferences.
 *   C1 and X4 accept a removal or narrowing only when a retired entry matches
 *   it exactly; every other breaking change still fails.
 *
 * Usage:
 *   node scripts/check-contract-registry.mjs                 # local checks
 *   node scripts/check-contract-registry.mjs --write         # regenerate §2 table
 *   node scripts/check-contract-registry.mjs --repos ../     # + cross-repo checks
 *   node scripts/check-contract-registry.mjs --repos ../ --suggest   # print found references
 *   --registry <file>  check an alternative registry file (used by tests)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, relative } from "node:path";
import { classify, canonical, contractContent, gitShow } from "./lib/contract-compat.mjs";
import { retiredProofError, retiredShapeErrors, retiredToken, uncoveredBreaking } from "./lib/contract-retire.mjs";

const root = new URL("..", import.meta.url).pathname;
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};

const REPOS = ["wasla-core", "wasla-market", "wasla-move-pro", "wasla-trust", "wasla-tools"];
const ROLES = new Set(["producer", "consumer", "simulator"]);
const STATUSES = new Set(["implemented", "test-only", "simulated", "deferred", "planned"]);
const REGISTRY_PATH = "contracts/registry.json";
const DOC_PATH = "docs/governance/CONTRACT_REGISTRY.md";

const errors = [];
const registry = JSON.parse(readFileSync(option("--registry") ?? join(root, REGISTRY_PATH), "utf8"));

// ---------------------------------------------------------------- contracts
function publishedContracts() {
  const out = new Map();
  for (const file of readdirSync(join(root, "contracts/events"))) {
    if (!file.endsWith(".schema.json") || file === "envelope.schema.json") continue;
    const id = file.replace(/\.schema\.json$/, "");
    out.set(id, { id, kind: "event", file: `contracts/events/${file}` });
  }
  for (const dir of ["contracts/notifications", "contracts/tools"]) {
    for (const file of readdirSync(join(root, dir))) {
      if (!file.endsWith(".schema.json")) continue;
      const id = file.replace(/\.schema\.json$/, "");
      out.set(id, { id, kind: dir.endsWith("tools") ? "tool-schema" : "notification-schema", file: `${dir}/${file}` });
    }
  }
  const lines = readFileSync(join(root, "contracts/openapi/core-v1.yaml"), "utf8").split("\n");
  const start = lines.indexOf("paths:");
  let path = null;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const p = /^ {2}(\/\S*):\s*$/.exec(line);
    if (p) {
      path = p[1];
      continue;
    }
    const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
    if (m && path) {
      const id = `${m[1].toUpperCase()} ${path}`;
      out.set(id, { id, kind: "http", file: "contracts/openapi/core-v1.yaml" });
    }
  }
  return out;
}

const published = publishedContracts();
const entries = new Map();
for (const entry of registry.contracts) {
  if (entries.has(entry.id)) errors.push(`L1 duplicate registry entry: ${entry.id}`);
  entries.set(entry.id, entry);
}
for (const id of published.keys()) if (!entries.has(id)) errors.push(`L1 contract not in registry: ${id} (add it to ${REGISTRY_PATH})`);
for (const id of entries.keys()) if (!published.has(id)) errors.push(`L1 registry entry names no published contract: ${id}`);

for (const entry of registry.contracts) {
  const where = `L2 ${entry.id}`;
  const pub = published.get(entry.id);
  if (pub && entry.kind !== pub.kind) errors.push(`${where}: kind ${entry.kind} but contract is ${pub.kind}`);
  if (pub && entry.file !== pub.file) errors.push(`${where}: file ${entry.file} but contract lives in ${pub.file}`);
  if (!REPOS.includes(entry.owner)) errors.push(`${where}: unknown owner ${entry.owner}`);
  if (!/^v\d+$/.test(entry.version ?? "")) errors.push(`${where}: version must be vN`);
  if (typeof entry.compatibility !== "string" || entry.compatibility.length < 10) errors.push(`${where}: compatibility rule required`);
  for (const party of entry.parties ?? []) {
    if (!REPOS.includes(party.repo)) errors.push(`${where}: unknown repo ${party.repo}`);
    if (!ROLES.has(party.role)) errors.push(`${where}: unknown role ${party.role}`);
    if (!STATUSES.has(party.status)) errors.push(`${where}: unknown status ${party.status}`);
    if (party.status === "implemented" && party.repo !== "wasla-core" && (party.evidence ?? []).length === 0) {
      errors.push(`${where}: ${party.repo} is "implemented" but lists no evidence path`);
    }
    if (["simulated", "deferred", "planned"].includes(party.status) && !party.note) {
      errors.push(`${where}: ${party.repo} status ${party.status} needs a note saying what is missing`);
    }
  }
  for (const ig of entry.ignoreReferences ?? []) {
    if (!ig.reason || ig.reason.length < 10) errors.push(`${where}: ignored reference ${ig.repo}:${ig.path} needs a reason`);
  }
}

// ------------------------------------------------- L4: Core's own claims
// The registry says what Core produces, consumes and serves; Core's source is
// checked for it, in both directions. A Core producer marked "implemented" that
// no code emits is a declared integration that does not exist; a Core consumer
// wired in app.ts with no registry party is an undeclared one.
function listTs(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listTs(full, out);
    else if (name.endsWith(".ts")) out.push(full);
  }
  return out;
}
const coreSource = listTs(join(root, "src")).map((f) => readFileSync(f, "utf8")).join("\n");
const normalizeSource = readFileSync(join(root, "src/platform/eventing/normalize.ts"), "utf8");
const appSource = readFileSync(join(root, "src/app.ts"), "utf8");
const coreParty = (entry, role) => (entry.parties ?? []).find((p) => p.repo === "wasla-core" && p.role === role);
for (const entry of registry.contracts) {
  const where = `L4 ${entry.id}`;
  if (entry.kind === "event") {
    const type = entry.id.replace(/\.v\d+$/, "");
    const literal = `"${type}"`;
    if (entry.owner === "wasla-core") {
      const emitted = coreSource.includes(literal);
      const producer = coreParty(entry, "producer");
      if (!producer) errors.push(`${where}: owned by wasla-core but no wasla-core producer party`);
      else if (producer.status === "implemented" && !emitted) errors.push(`${where}: wasla-core producer is "implemented" but no code in src/ emits ${literal}`);
      else if (producer.status !== "implemented" && emitted) errors.push(`${where}: src/ emits ${literal} but the wasla-core producer is "${producer.status}"`);
    } else {
      const normalised = new RegExp(`^\\s{2}${literal.replace(/\./g, "\\.")}:\\s*\\{`, "m").test(normalizeSource);
      const subscribed = new RegExp(`bus\\.subscribe\\([^)]*${literal.replace(/\./g, "\\.")}`, "s").test(appSource);
      const consumer = coreParty(entry, "consumer");
      const wired = normalised && subscribed;
      if (consumer?.status === "implemented" && !wired) {
        errors.push(`${where}: wasla-core consumer is "implemented" but ${normalised ? "" : "normalize.ts has no rule"}${!normalised && !subscribed ? " and " : ""}${subscribed ? "" : "app.ts has no bus.subscribe"} for ${literal}`);
      }
      if (wired && consumer?.status !== "implemented") errors.push(`${where}: Core consumes ${literal} (normalize.ts + app.ts) but the registry has no implemented wasla-core consumer`);
    }
  }
  if (entry.kind === "http") {
    const route = `"${entry.id.split(" ")[1].replace(/\{([^}]+)\}/g, ":$1")}"`;
    if (!coreSource.includes(route)) errors.push(`${where}: published in OpenAPI but no route in src/ registers ${route}`);
  }
}

// ---------------------------------------------------------------- waivers
// A stale pin (X4) or a vendored copy behind Core (X3) is a failure unless a
// waiver justifies it. A waiver is narrow by construction: it names the exact
// consumer revision it covers (so bumping the pin or refreshing the copy retires
// it), the exact contracts or file, a reason, and an expiry at most 30 days out.
// It can never excuse a breaking change (C1/X4 classify the diff), and a waiver
// that matches nothing fails, so dead justifications cannot accumulate.
const today = new Date().toISOString().slice(0, 10);
const maxExpiry = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
const waivers = registry.waivers ?? [];
const usedWaivers = new Set();
waivers.forEach((w, i) => {
  const where = `W waiver[${i}] ${w.kind} ${w.repo}`;
  if (!["pin", "vendored"].includes(w.kind)) errors.push(`${where}: kind must be pin or vendored`);
  if (!REPOS.includes(w.repo) || w.repo === "wasla-core") errors.push(`${where}: unknown consumer repo`);
  if (!/^[0-9a-f]{40}$/.test(w.coreSha ?? "")) errors.push(`${where}: coreSha must be the full 40-hex Core commit the consumer is on`);
  if (typeof w.reason !== "string" || w.reason.trim().split(/\s+/).length < 8) errors.push(`${where}: reason must say why (8+ words)`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(w.expires ?? "")) errors.push(`${where}: expires must be YYYY-MM-DD`);
  else if (w.expires < today) errors.push(`${where}: expired on ${w.expires} — bump the pin / refresh the copy, or renew with a new reason`);
  else if (w.expires > maxExpiry) errors.push(`${where}: expires ${w.expires} is more than 30 days out`);
  if (w.kind === "pin" && !(Array.isArray(w.contracts) && w.contracts.length)) errors.push(`${where}: list the contracts the stale pin is excused for`);
  if (w.kind === "vendored" && !w.path) errors.push(`${where}: path of the vendored copy is required`);
});

// ---------------------------------------------------------------- retired
// Owner-decided removals (docs/governance/CONTRACT_REGISTRY.md §5). R0 here;
// R1 (history proof) below once git is needed; R2 (consumers) in --repos mode.
const retired = registry.retired ?? [];
errors.push(...retiredShapeErrors(retired, new Set(registry.contracts.map((e) => e.id))));
const retiredKind = (id) => (/^[A-Z]+ \//.test(id) ? "http" : "event");

// ------------------------------------------- C1: compatibility against base
// `--base <rev>` (or `--base auto`: the merge-base with origin/main, or the
// first parent when HEAD is already on main). Any breaking change to a contract
// someone other than its owner depends on — a consumer party of any status, or
// a vendored copy — fails: within a version only additive optional fields are
// allowed (R-3), so the change has to ship as a new .vN / /v2 instead.
const baseOption = option("--base");
let compatReport = null;
if (baseOption) {
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let base = baseOption;
  if (baseOption === "auto") {
    const head = git("rev-parse", "HEAD");
    let mb = "";
    try {
      mb = git("merge-base", "HEAD", "origin/main");
    } catch {
      errors.push("C1 --base auto: origin/main is not available (fetch-depth 0 and a fetched origin/main are required)");
    }
    base = mb === head ? git("rev-parse", "HEAD^1") : mb;
  }
  if (base) {
    const vendoredCore = new Set((registry.vendored ?? []).map((v) => v.core));
    const consumedBy = (entry) => {
      const others = (entry.parties ?? []).filter((p) => p.repo !== entry.owner && p.role === "consumer").map((p) => p.repo);
      if (vendoredCore.has(entry.file)) others.push(...registry.vendored.filter((v) => v.core === entry.file).map((v) => `${v.repo} (vendored)`));
      return [...new Set(others)];
    };
    const atBase = (f) => gitShow(root, base, f);
    const atHead = (f) => {
      try {
        return readFileSync(join(root, f), "utf8");
      } catch {
        return null;
      }
    };
    const baseCache = new Map();
    const headCache = new Map();
    compatReport = { base, changed: [] };
    const baseRegistry = JSON.parse(atBase(REGISTRY_PATH) ?? '{"contracts":[]}');
    const candidates = new Map(baseRegistry.contracts.map((e) => [e.id, e]));
    for (const e of registry.contracts) candidates.set(e.id, { ...candidates.get(e.id), ...e });
    for (const entry of candidates.values()) {
      const before = await contractContent(entry, atBase, baseCache);
      if (before === undefined) continue; // new contract: nothing to break
      const after = await contractContent(entry, atHead, headCache);
      const consumers = consumedBy(baseRegistry.contracts.find((e) => e.id === entry.id) ?? entry);
      if (after === undefined) {
        const retiredHere = uncoveredBreaking(retired, entry.id, ["contract removed"], before, after).length === 0;
        compatReport.changed.push({ id: entry.id, breaking: ["contract removed"], additive: [], retired: retiredHere });
        if (consumers.length && !retiredHere) errors.push(`C1 ${entry.id}: removed, but consumed by ${consumers.join(", ")} — keep it published until every consumer has moved off it`);
        continue;
      }
      if (canonical(before) === canonical(after)) continue;
      const diff = classify(before, after);
      const unretired = uncoveredBreaking(retired, entry.id, diff.breaking, before, after);
      compatReport.changed.push({ id: entry.id, ...diff, breaking: unretired, retired: diff.breaking.length - unretired.length });
      if (unretired.length && consumers.length) {
        errors.push(`C1 ${entry.id}: breaking change for ${consumers.join(", ")}: ${unretired.slice(0, 5).join("; ")}${unretired.length > 5 ? " …" : ""} — publish a new version (.vN or /v2) beside this one instead (R-3), or retire the surface by owner decision (registry "retired")`);
      }
    }
    // The envelope is not a registry entry but every event consumer depends on it.
    const envBefore = atBase("contracts/events/envelope.schema.json");
    const envAfter = atHead("contracts/events/envelope.schema.json");
    if (envBefore && envAfter && canonical(JSON.parse(envBefore)) !== canonical(JSON.parse(envAfter))) {
      const diff = classify(JSON.parse(envBefore), JSON.parse(envAfter));
      compatReport.changed.push({ id: "envelope", ...diff });
      if (diff.breaking.length) errors.push(`C1 envelope: breaking change for every event consumer: ${diff.breaking.slice(0, 5).join("; ")}`);
    }
    process.stdout.write(
      `\nCompatibility against ${base.slice(0, 12)}: ${compatReport.changed.length ? compatReport.changed.map((c) => `${c.id} (${c.retired === true ? "retired" : c.breaking.length ? `breaking: ${c.breaking.length}` : c.retired ? `retired: ${c.retired}` : "additive"})`).join(", ") : "no contract changed"}\n`,
    );
  }
}

// -------------------------------------------- R1: retirements are history
// A retired entry must record a removal that happened: the surface existed at
// `since` (an ancestor of HEAD) and is gone at HEAD. An entry for a surface
// still published, or one that never existed, fails — the list can record an
// owner-decided removal but never pre-authorise one.
if (retired.length && (baseOption || option("--repos"))) {
  const readNow = (f) => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch {
      return null;
    }
  };
  const caches = new Map();
  const nowCache = new Map();
  for (const [i, r] of retired.entries()) {
    if (!/^[0-9a-f]{40}$/.test(r.since ?? "")) continue; // R0 already failed it
    const where = `R1 retired[${i}] ${r.kind} ${r.id}${r.pointer ? ` ${r.pointer}` : ""}${r.value ? ` "${r.value}"` : ""}`;
    try {
      execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", r.since, "HEAD"], { stdio: "ignore" });
    } catch {
      errors.push(`${where}: since ${r.since.slice(0, 12)} is not on Core history (fetch-depth 0?)`);
      continue;
    }
    const sinceRegistry = JSON.parse(gitShow(root, r.since, REGISTRY_PATH) ?? '{"contracts":[]}');
    const def = sinceRegistry.contracts.find((e) => e.id === r.id) ?? registry.contracts.find((e) => e.id === r.id);
    const shape = def ?? { id: r.id, kind: retiredKind(r.id), file: retiredKind(r.id) === "http" ? "contracts/openapi/core-v1.yaml" : `contracts/events/${r.id}.schema.json` };
    if (!caches.has(r.since)) caches.set(r.since, new Map());
    const then = await contractContent(shape, (f) => gitShow(root, r.since, f), caches.get(r.since));
    const now = await contractContent(shape, readNow, nowCache);
    const why = retiredProofError(r, then, now, classify);
    if (why) errors.push(`${where}: does not record a removal — ${why}`);
  }
}

// ------------------------------------------------------------ generated doc
function shortRepo(r) {
  return r.replace(/^wasla-/, "");
}
function renderTable() {
  const rows = [
    "| العقد | النوع | المالك | النسخة | المنتجون | المستهلكون | محاكيات/اختبار فقط | الاختبار عبر المستودعات |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const fmt = (p) => `${shortRepo(p.repo)} (${p.status})`;
  for (const e of [...registry.contracts].sort((a, b) => a.id.localeCompare(b.id))) {
    const parties = e.parties ?? [];
    const producers = parties.filter((p) => p.role === "producer").map(fmt).join("، ") || (e.kind === "http" ? "core" : "—");
    const consumers = parties.filter((p) => p.role === "consumer" && p.status !== "test-only").map(fmt).join("، ") || (e.generic ? "عامّ (منصّات التشغيل)" : "لا مستهلك خارجي");
    const sims = parties.filter((p) => p.role === "simulator" || p.status === "test-only").map(fmt).join("، ") || "—";
    const tests = parties.flatMap((p) => (p.tests ?? []).map((t) => `${shortRepo(p.repo)}:\`${t}\``)).slice(0, 3).join("<br>") || "—";
    rows.push(`| \`${e.id}\` | ${e.kind} | ${shortRepo(e.owner)} | ${e.version} | ${producers} | ${consumers} | ${sims} | ${tests} |`);
  }
  return rows.join("\n");
}
function renderPins(pins) {
  if (!pins) return "_يُملأ في وضع `--repos` (CI)._";
  return [
    "| المستودع | Core المختبر معه | مصدر التثبيت | على تاريخ Core | عقود تغيّرت منذه |",
    "| --- | --- | --- | --- | --- |",
    ...pins.map((p) => `| ${shortRepo(p.repo)} | \`${p.sha?.slice(0, 12) ?? "—"}\` | \`${p.source}\` | ${p.onHistory ? "نعم" : "لا"} | ${p.changed.length ? `${p.changed.map((f) => `\`${f}\``).join("، ")}${p.waived ? " (مُبرَّر بإعفاء مؤقت)" : ""}` : "لا شيء"} |`),
  ].join("\n");
}

const docFull = join(root, DOC_PATH);
const doc = readFileSync(docFull, "utf8");
const BEGIN = "<!-- registry:begin (generated by scripts/check-contract-registry.mjs --write; do not edit) -->";
const END = "<!-- registry:end -->";
const table = renderTable();
const block = `${BEGIN}\n${table}\n${END}`;
const re = new RegExp(`${BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
if (flag("--write")) {
  if (!re.test(doc)) {
    errors.push(`L3 ${DOC_PATH}: markers missing`);
  } else {
    writeFileSync(docFull, doc.replace(re, block));
  }
} else if (!re.test(doc)) {
  errors.push(`L3 ${DOC_PATH}: generated-table markers missing`);
} else if (doc.match(re)[0] !== block) {
  errors.push(`L3 ${DOC_PATH}: §2 table is stale — run node scripts/check-contract-registry.mjs --write`);
}

// ------------------------------------------------------- cross-repository
const reposDir = option("--repos");
let pinReport = null;
if (reposDir) {
  const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", ".turbo", ".next", "archive", "docs", "contracts", "evidence"]);
  const SKIP_FILE = /(\.md|\.lock|pnpm-lock\.yaml|package-lock\.json|bun\.lock|\.map|\.png|\.jpg|\.svg|\.ico|\.woff2?|\.snap)$/;
  const NOISE = /(component-ownership\.json|\.env\.example|env-registry\.json|secret-inventory\.json|^tools\/doc-gate\/|wasla-migration-matrix\.ts)/;
  const TEST = /(__tests__\/|(^|\/)tests?\/|\.test\.|\.spec\.|e2e)/;

  function walk(dir, base, out = []) {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name) || name.startsWith(".") && name !== ".github") continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full, base, out);
      else if (!SKIP_FILE.test(name) && st.size < 2_000_000) out.push(relative(base, full));
    }
    return out;
  }
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  function matcher(entry) {
    if (entry.kind === "http") {
      const path = entry.id.split(" ")[1];
      const param = "(?:\\$\\{[^}]*\\}|[^/\"'`\\s?]+|[\"'`]\\s*\\+)";
      const body = path
        .split(/(\{[^}]+\})/)
        .map((seg) => (seg.startsWith("{") ? param : esc(seg)))
        .join("");
      return new RegExp(`${body}(?=["'\`?\\s)]|$)`, "m");
    }
    const token = entry.id.replace(/\.v\d+$/, "");
    return new RegExp(`${esc(token)}(?![_a-z])`);
  }

  const files = {};
  for (const repo of REPOS.filter((r) => r !== "wasla-core")) {
    const dir = join(reposDir, repo);
    if (!existsSync(dir)) {
      errors.push(`X0 --repos ${reposDir}: missing checkout ${repo}`);
      continue;
    }
    files[repo] = walk(dir, dir).filter((f) => !NOISE.test(f));
  }
  const cache = new Map();
  const read = (repo, f) => {
    const k = `${repo}:${f}`;
    if (!cache.has(k)) {
      try {
        cache.set(k, readFileSync(join(reposDir, repo, f), "utf8"));
      } catch {
        cache.set(k, null);
      }
    }
    return cache.get(k);
  };

  const suggestions = [];
  for (const entry of registry.contracts) {
    if (entry.generic) continue;
    const rx = matcher(entry);
    const declared = new Map();
    for (const p of entry.parties ?? []) {
      if (p.repo === "wasla-core") continue;
      for (const f of [...(p.evidence ?? []), ...(p.tests ?? [])]) declared.set(`${p.repo}:${f}`, p);
    }
    const ignored = new Set((entry.ignoreReferences ?? []).map((i) => `${i.repo}:${i.path}`));
    // X1: declared paths still reference the contract
    for (const [key] of declared) {
      const [repo, f] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      if (!files[repo]) continue;
      const text = read(repo, f);
      if (text === null) errors.push(`X1 ${entry.id}: ${repo}:${f} is listed but does not exist`);
      else if (!rx.test(text)) errors.push(`X1 ${entry.id}: ${repo}:${f} is listed but no longer references the contract`);
    }
    // X2: undeclared references
    for (const [repo, list] of Object.entries(files)) {
      for (const f of list) {
        const key = `${repo}:${f}`;
        if (declared.has(key) || ignored.has(key)) continue;
        const text = read(repo, f);
        if (text && rx.test(text)) {
          const kind = TEST.test(f) ? "test" : "source";
          suggestions.push(`${entry.id}\t${repo}\t${kind}\t${f}`);
          errors.push(`X2 ${entry.id}: undeclared ${kind} reference in ${repo}:${f} — declare it in ${REGISTRY_PATH} (parties) or ignoreReferences with a reason`);
        }
      }
    }
  }
  // R2: a retired surface has no consumer left. Whole contracts by the same
  // matcher as X2; a narrowed property or enum value by a file that references
  // the contract AND names the property / quotes the value. No waiver and no
  // ignoreReferences: the owner retired it, so a reference is a defect. The one
  // scope rule: applied SQL migrations (`migrations/*.sql`) are history that
  // must never be edited (a forward migration is the only change allowed), so
  // the migration that created a retired surface cannot be "fixed" — it is
  // excluded by class, not by file, and every other file is scanned.
  const MIGRATION_HISTORY = /(^|\/)migrations\/[^/]+\.sql$/;
  for (const r of retired) {
    if (!r.id) continue;
    const rx = matcher({ kind: retiredKind(r.id), id: r.id });
    const token = r.kind === "contract" ? null : retiredToken(r);
    for (const [repo, list] of Object.entries(files)) {
      for (const f of list) {
        if (MIGRATION_HISTORY.test(f)) continue;
        const text = read(repo, f);
        if (!text || !rx.test(text) || (token && !token.test(text))) continue;
        const what = r.kind === "contract" ? r.id : `${r.id} ${r.kind === "property" ? r.pointer : `${r.pointer} "${r.value}"`}`;
        errors.push(`R2 retired ${what}: still referenced in ${repo}:${f} — remove the reference (a retired surface has no waiver)`);
      }
    }
  }
  if (flag("--suggest")) process.stdout.write(`${suggestions.join("\n")}\n`);

  const coreGit = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  let head = "";
  try {
    head = coreGit("rev-parse", "HEAD");
  } catch {
    errors.push("X4 Core checkout has no git history");
  }
  const readHead = (f) => {
    try {
      return readFileSync(join(root, f), "utf8");
    } catch {
      return null;
    }
  };
  const headCache = new Map();
  /** Breaking changes to one Core file between a revision and HEAD (any contract kind). */
  async function fileBreaking(coreFile, sha) {
    if (coreFile.endsWith(".yaml")) {
      const ops = registry.contracts.filter((e) => e.file === coreFile);
      const cache = new Map();
      const out = [];
      for (const e of ops) {
        const before = await contractContent(e, (f) => gitShow(root, sha, f), cache);
        const after = await contractContent(e, readHead, headCache);
        if (before === undefined) continue;
        // A change a retired entry matches exactly is declared, not breaking
        // (R-7) — the same rule C1 and X4 apply; R2 separately proves no
        // consumer still references the retired surface.
        if (after === undefined) out.push(...uncoveredBreaking(retired, e.id, ["contract removed"], before, after).map(() => `${e.id} removed`));
        else out.push(...uncoveredBreaking(retired, e.id, classify(before, after).breaking, before, after).map((b) => `${e.id} ${b}`));
      }
      return out;
    }
    const before = gitShow(root, sha, coreFile);
    const after = readHead(coreFile);
    if (before === null) return [];
    const entry = registry.contracts.find((e) => e.file === coreFile);
    if (after === null) return entry && uncoveredBreaking(retired, entry.id, ["contract removed"], JSON.parse(before), undefined).length === 0 ? [] : [`${coreFile} removed`];
    const breaking = classify(JSON.parse(before), JSON.parse(after)).breaking;
    return entry ? uncoveredBreaking(retired, entry.id, breaking, JSON.parse(before), JSON.parse(after)) : breaking;
  }
  const waiverFor = (kind, repo, test) =>
    waivers.findIndex((w) => w.kind === kind && w.repo === repo && test(w));

  // X3: vendored copies are byte-identical to Core HEAD — or, with a waiver,
  // byte-identical to the Core commit the waiver names and only additively behind.
  for (const v of registry.vendored ?? []) {
    const theirs = join(reposDir, v.repo, v.path);
    if (!existsSync(theirs)) {
      errors.push(`X3 vendored copy missing: ${v.repo}:${v.path}`);
      continue;
    }
    const copy = readFileSync(theirs);
    if (copy.equals(readFileSync(join(root, v.core)))) continue;
    const i = waiverFor("vendored", v.repo, (w) => w.path === v.path);
    if (i === -1) {
      errors.push(`X3 ${v.repo}:${v.path} differs from Core ${v.core} — refresh the vendored copy (and its provenance) in ${v.repo}`);
      continue;
    }
    usedWaivers.add(i);
    const w = waivers[i];
    const atSha = gitShow(root, w.coreSha, v.core);
    if (atSha === null || !copy.equals(Buffer.from(atSha))) {
      errors.push(`X3 ${v.repo}:${v.path} differs from Core ${v.core} at the waiver's ${w.coreSha.slice(0, 12)} too — the copy matches no Core revision it claims`);
      continue;
    }
    const breaking = await fileBreaking(v.core, w.coreSha);
    if (breaking.length) errors.push(`X3 ${v.repo}:${v.path} is behind a BREAKING Core change since ${w.coreSha.slice(0, 12)} (${breaking.slice(0, 3).join("; ")}) — a waiver cannot excuse that`);
  }

  // X3b: no undeclared vendored copy. Any file in a consumer that carries a Core
  // contract's $id, or is Core's OpenAPI document, must be listed in `vendored`
  // so it is held to byte identity; an unlisted copy drifts with nothing noticing.
  const coreIds = new Map();
  for (const e of registry.contracts) {
    if (e.kind === "http") continue;
    const id = JSON.parse(readFileSync(join(root, e.file), "utf8")).$id;
    if (id) coreIds.set(id, e.file);
  }
  coreIds.set(JSON.parse(readFileSync(join(root, "contracts/events/envelope.schema.json"), "utf8")).$id, "contracts/events/envelope.schema.json");
  const declaredCopies = new Set((registry.vendored ?? []).map((v) => `${v.repo}:${v.path}`));
  const walkCopies = (dir, base, out = []) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".git") continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walkCopies(full, base, out);
      else if (/\.(json|ya?ml)$/.test(name) && st.size < 2_000_000) out.push(relative(base, full));
    }
    return out;
  };
  for (const repo of Object.keys(files)) {
    for (const f of walkCopies(join(reposDir, repo), join(reposDir, repo))) {
      if (declaredCopies.has(`${repo}:${f}`)) continue;
      const text = read(repo, f);
      if (!text) continue;
      let core = null;
      if (/^title: WASLA CORE API$/m.test(text)) core = "contracts/openapi/core-v1.yaml";
      else if (f.endsWith(".json")) {
        try {
          core = coreIds.get(JSON.parse(text).$id) ?? null;
        } catch {
          /* not JSON we can read: not a schema copy */
        }
      }
      if (core) errors.push(`X3 undeclared vendored copy of Core ${core} at ${repo}:${f} — add it to "vendored" in ${REGISTRY_PATH} so drift is caught`);
    }
  }

  // X3c: Tools records the Core commit and sha256 of every schema it vendors
  // (schemas/PIN.json). The recorded hashes must be the files' hashes, and the
  // files must be what Core had at the recorded commit — a pin that lies about
  // provenance would make X4 judge the wrong revision.
  const toolsPin = read("wasla-tools", "schemas/PIN.json");
  if (files["wasla-tools"] && toolsPin) {
    const pin = JSON.parse(toolsPin);
    for (const [name, digest] of Object.entries(pin.files ?? {})) {
      const local = read("wasla-tools", `schemas/${name}`);
      const sha = (t) => `sha256:${createHash("sha256").update(t).digest("hex")}`;
      if (local === null) errors.push(`X3 wasla-tools:schemas/PIN.json lists ${name} but the file is missing`);
      else if (sha(local) !== digest) errors.push(`X3 wasla-tools:schemas/PIN.json records ${digest.slice(0, 19)}… for ${name} but the file hashes to ${sha(local).slice(0, 19)}…`);
      const atPin = gitShow(root, pin.commit, `${pin.path}${name}`);
      if (atPin === null) errors.push(`X3 wasla-tools:schemas/PIN.json: Core ${String(pin.commit).slice(0, 12)} has no ${pin.path}${name}`);
      else if (local !== null && atPin !== local) errors.push(`X3 wasla-tools:schemas/${name} is not what Core had at its pinned ${String(pin.commit).slice(0, 12)}`);
    }
  }

  // X4: Core pins. Judged per contract on meaning (annotation-stripped, HTTP per
  // operation with $refs resolved), not per file: a consumer is stale when a
  // contract IT USES changed since the Core commit it was tested against.
  pinReport = [];
  for (const pin of registry.corePins ?? []) {
    const text = read(pin.repo, pin.file);
    const m = text ? new RegExp(pin.pattern).exec(text) : null;
    if (!m) {
      errors.push(`X4 ${pin.repo}:${pin.file}: Core pin not found (pattern ${pin.pattern})`);
      continue;
    }
    const sha = m[1];
    let onHistory = false;
    try {
      execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", sha, head], { stdio: "ignore" });
      onHistory = true;
    } catch {
      /* not an ancestor or unknown */
    }
    const participates = registry.contracts.filter(
      (e) => e.owner === pin.repo || (e.parties ?? []).some((p) => p.repo === pin.repo && p.status !== "test-only"),
    );
    const changed = [];
    const breaking = [];
    if (onHistory) {
      const pinCache = new Map();
      const atPin = (f) => gitShow(root, sha, f);
      for (const e of participates) {
        const before = await contractContent(e, atPin, pinCache);
        const after = await contractContent(e, readHead, headCache);
        if (before === undefined && after === undefined) continue;
        if (before !== undefined && after !== undefined && canonical(before) !== canonical(after)) {
          // Changes a retired entry covers do not count: R2 proves the consumer
          // no longer references the retired surface.
          const diff = classify(before, after);
          const unretired = uncoveredBreaking(retired, e.id, diff.breaking, before, after);
          if (unretired.length || diff.additive.length || diff.breaking.length === 0) {
            changed.push(e.id);
            breaking.push(...unretired.map((b) => `${e.id} ${b}`));
          }
        } else if (before === undefined || after === undefined) {
          changed.push(e.id);
          if (after === undefined) breaking.push(`${e.id} removed`);
        }
      }
      if (participates.some((e) => e.kind === "event")) {
        const envPin = atPin("contracts/events/envelope.schema.json");
        const envHead = readHead("contracts/events/envelope.schema.json");
        if (envPin && envHead && canonical(JSON.parse(envPin)) !== canonical(JSON.parse(envHead))) {
          changed.push("envelope");
          breaking.push(...classify(JSON.parse(envPin), JSON.parse(envHead)).breaking.map((b) => `envelope ${b}`));
        }
      }
    }
    let waived = false;
    if (changed.length) {
      const i = waiverFor("pin", pin.repo, (w) => w.coreSha === sha && changed.every((c) => w.contracts.includes(c)));
      if (i !== -1) {
        usedWaivers.add(i);
        if (breaking.length) errors.push(`X4 ${pin.repo}: waiver cannot excuse BREAKING changes since ${sha.slice(0, 12)}: ${breaking.slice(0, 3).join("; ")}`);
        else waived = true;
      }
    }
    pinReport.push({ repo: pin.repo, sha, source: pin.file, onHistory, changed, waived });
    if (!onHistory) errors.push(`X4 ${pin.repo}: pinned Core ${sha.slice(0, 12)} is not on Core history (fetch-depth 0?)`);
    if (changed.length && !waived) {
      errors.push(`X4 ${pin.repo}: tested against Core ${sha.slice(0, 12)}, but contracts it uses changed since: ${changed.join(", ")} — re-run its Core compatibility tests and bump the pin (or add a time-boxed "waivers" entry with the reason)`);
    }
  }
  waivers.forEach((w, i) => {
    if (!usedWaivers.has(i)) errors.push(`W waiver[${i}] ${w.kind} ${w.repo}: matches nothing — remove it (a justification for a drift that is not there is a hole waiting to be used)`);
  });
  if (flag("--pins-json")) writeFileSync(option("--pins-json"), JSON.stringify(pinReport, null, 2));
  process.stdout.write(`\nCore pins (versions each repository was tested against):\n${renderPins(pinReport)}\n`);
}

if (errors.length) {
  process.stderr.write(`contract registry: ${errors.length} problem(s)\n${errors.map((e) => `  ✗ ${e}`).join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(
  `contract registry: ${registry.contracts.length} entries, ${published.size} published contracts${reposDir ? ", cross-repository checks passed" : " (local checks)"}\n`,
);
