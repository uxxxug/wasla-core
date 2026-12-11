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
 * Usage:
 *   node scripts/check-contract-registry.mjs                 # local checks
 *   node scripts/check-contract-registry.mjs --write         # regenerate §2 table
 *   node scripts/check-contract-registry.mjs --repos ../     # + cross-repo checks
 *   node scripts/check-contract-registry.mjs --repos ../ --suggest   # print found references
 *   --registry <file>  check an alternative registry file (used by tests)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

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
    ...pins.map((p) => `| ${shortRepo(p.repo)} | \`${p.sha?.slice(0, 12) ?? "—"}\` | \`${p.source}\` | ${p.onHistory ? "نعم" : "لا"} | ${p.changed.length ? p.changed.map((f) => `\`${f}\``).join("، ") : "لا شيء"} |`),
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
  if (flag("--suggest")) process.stdout.write(`${suggestions.join("\n")}\n`);

  // X3: vendored copies are byte-identical
  for (const v of registry.vendored ?? []) {
    const theirs = join(reposDir, v.repo, v.path);
    if (!existsSync(theirs)) {
      errors.push(`X3 vendored copy missing: ${v.repo}:${v.path}`);
      continue;
    }
    if (!readFileSync(theirs).equals(readFileSync(join(root, v.core)))) {
      errors.push(`X3 ${v.repo}:${v.path} differs from Core ${v.core} — refresh the vendored copy (and its provenance) in ${v.repo}`);
    }
  }

  // X4: Core pins
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  let head = "";
  try {
    head = git("rev-parse", "HEAD");
  } catch {
    errors.push("X4 Core checkout has no git history");
  }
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
    const participates = registry.contracts
      .filter((e) => e.owner === pin.repo || (e.parties ?? []).some((p) => p.repo === pin.repo && p.status !== "test-only"))
      .map((e) => e.file);
    const surface = [...new Set(participates)];
    let changed = [];
    if (onHistory && surface.length) {
      const out = git("diff", "--name-only", sha, head, "--", ...surface);
      changed = out ? out.split("\n") : [];
    }
    pinReport.push({ repo: pin.repo, sha, source: pin.file, onHistory, changed });
    if (!onHistory) errors.push(`X4 ${pin.repo}: pinned Core ${sha.slice(0, 12)} is not on Core history (fetch-depth 0?)`);
    if (changed.length) {
      errors.push(`X4 ${pin.repo}: tested against Core ${sha.slice(0, 12)}, but contracts it uses changed since: ${changed.join(", ")} — re-run its Core compatibility tests and bump the pin`);
    }
  }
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
