// Tests for the doc-gate engine. Identical in every Wasla repository.
// Run: node --test tools/doc-gate/
//
// Two layers:
//   1. Engine behaviour against a fixed fixture policy (same everywhere).
//   2. The repository's real policy.json: integrity + the `examples` it declares.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDeclaration, meaningfulWords, globToRegExp, ENGINE_VERSION } from "./doc-gate.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE = join(HERE, "doc-gate.mjs");

const FIXTURE_POLICY = {
  engineVersion: ENGINE_VERSION,
  repository: "fixture",
  documentation: ["**/*.md"],
  minimumWords: 8,
  defaultCategory: "code",
  ledger: { label: "ledger", paths: ["ROADMAP.md"], skipWhenExempt: true },
  exemption: { minimumWords: 12, maxFiles: 3, maxLines: 40 },
  override: { label: "doc-gate-override", approvers: ["owner"], ledger: "docs/governance/DOC_GATE_OVERRIDES.md" },
  categories: [
    { id: "contract-event", title: "event", paths: ["contracts/events/**"],
      requires: [{ label: "catalog", paths: ["docs/event-catalog.md"] }],
      mentions: [{ when: "^contracts/events/(?<name>[a-z]+\\.[a-z_]+\\.[a-z_]+)\\.v\\d+\\.schema\\.json$", in: ["docs/event-catalog.md"] }] },
    { id: "data-migration", title: "migration", paths: ["db/**"], requires: [{ label: "data", paths: ["docs/data-ownership.md"] }] },
    { id: "tests", title: "tests", paths: ["tests/**"], exemptable: true, resolvesTo: ["tests", "product-behavior", "internal"],
      requires: [{ label: "test policy", paths: ["docs/test-policy.md"] }] },
    { id: "code", title: "code", paths: ["src/**"], declarable: false, resolvesTo: ["product-behavior", "internal"] },
    { id: "product-behavior", title: "behaviour", requires: [{ label: "capability", paths: ["docs/capabilities/*.md"] }] },
    { id: "internal", title: "internal", exemptable: true, requiresExemption: true, requires: [] },
  ],
};

const LONG = "This paragraph explains the new behaviour of the identity link flow and its retries in detail.";
const LONG_AR = "يشرح هذا المقطع سلوك ربط الهوية الجديد وإعادة المحاولة ومعالجة التكرار بالتفصيل الكامل.";

function body({ types = [], docs = [], rationale = "these documents describe exactly the surface this change touches", exempt = "" } = {}) {
  return [
    "## Summary", "x",
    "<!-- doc-gate:begin -->",
    `Change-Type: ${types.join(", ")}`,
    `Docs-Updated: ${docs.join(", ")}`,
    `Rationale: ${rationale}`,
    exempt ? `Doc-Exempt: ${exempt}` : "",
    "<!-- doc-gate:end -->",
  ].join("\n");
}

const BASE_FILES = {
  "ROADMAP.md": "# Roadmap\n\n- earlier entry about something that already happened in the project\n",
  "docs/event-catalog.md": "# Catalog\n\n| `core.identity.verified` | 1 | CORE |\n",
  "docs/data-ownership.md": "# Data\n\nCore owns identity.\n",
  "docs/test-policy.md": "# Tests\n\nAll tests run.\n",
  "docs/capabilities/identity.md": "# Identity\n\nLine one\nLine two\nLine three\n",
  "docs/governance/DOC_GATE_OVERRIDES.md": "# Overrides\n",
  "README.md": "# Readme\n",
  "src/a.ts": "export const a = 1;\n",
  "db/0001.sql": "create table t(id int);\n",
};

function scenario({ base = BASE_FILES, change = {}, remove = [], policy = FIXTURE_POLICY, prBody = "", labels = "", actor = "", pr = "7", extraArgs = [] }) {
  const dir = mkdtempSync(join(tmpdir(), "doc-gate-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  g("config", "commit.gpgsign", "false");
  const put = (files) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), typeof c === "function" ? c(readFileSync(join(dir, p), "utf8")) : c);
    }
  };
  put({ ...base, "tools/doc-gate/policy.json": JSON.stringify(policy) });
  g("add", "-A");
  g("commit", "-qm", "base");
  const baseSha = g("rev-parse", "HEAD").trim();
  g("checkout", "-qb", "feature");
  put(change);
  for (const r of remove) rmSync(join(dir, r));
  g("add", "-A");
  g("commit", "-qm", "change", "--allow-empty");
  const bodyFile = join(dir, ".pr-body");
  writeFileSync(bodyFile, prBody);
  const args = [ENGINE, "--repo-dir", dir, "--base", baseSha, "--head", "HEAD", "--body-file", bodyFile, "--pr", pr, ...extraArgs];
  if (labels) args.push("--labels", labels);
  if (actor) args.push("--override-actor", actor);
  const r = spawnSync(process.execPath, args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

const ok = (r) => assert.equal(r.code, 0, r.out);
const fails = (r, re) => { assert.equal(r.code, 1, r.out); if (re) assert.match(r.out, re); };

// ── unit ──────────────────────────────────────────────────────────────
test("glob: ** spans directories, * does not", () => {
  assert.ok(globToRegExp("docs/**").test("docs/a/b.md"));
  assert.ok(globToRegExp("**/*.md").test("README.md"));
  assert.ok(globToRegExp("**/*.md").test("a/b/c.md"));
  assert.ok(!globToRegExp("docs/*.md").test("docs/a/b.md"));
  assert.ok(globToRegExp("docs/{a,b}.md").test("docs/b.md"));
});

test("meaningfulWords ignores markdown noise, comments and diacritics-only tokens", () => {
  assert.equal(meaningfulWords("| --- | --- |").length, 0);
  assert.equal(meaningfulWords("<!-- hidden words here -->").length, 0);
  assert.ok(meaningfulWords(LONG_AR).length >= 8);
});

test("parseDeclaration reads fields and ignores text outside the block", () => {
  const d = parseDeclaration("Change-Type: fake\n" + body({ types: ["internal"], docs: ["ROADMAP.md"], exempt: "why" }));
  assert.deepEqual(d.changeTypes, ["internal"]);
  assert.deepEqual(d.docsUpdated, ["ROADMAP.md"]);
  assert.equal(d.exempt, "why");
  assert.equal(parseDeclaration("no block"), null);
});

// ── accepted ─────────────────────────────────────────────────────────
test("PASS: documentation-only change needs no declaration", () => {
  ok(scenario({ change: { "README.md": `# Readme\n\n${LONG}\n` } }));
});

test("PASS: event contract + catalog entry naming the event + ledger", () => {
  ok(scenario({
    change: {
      "contracts/events/move.identity.linked.v1.schema.json": "{}",
      "docs/event-catalog.md": (s) => `${s}| \`move.identity.linked\` | 1 | MOVE | produced by Move Pro after channel proof, consumed by Core |\n`,
      "ROADMAP.md": (s) => `${s}- ${LONG}\n`,
    },
    prBody: body({ types: ["contract-event"], docs: ["docs/event-catalog.md", "ROADMAP.md"] }),
  }));
});

test("PASS: Arabic documentation counts as substantive", () => {
  ok(scenario({
    change: { "db/0002.sql": "alter table t add c int;", "docs/data-ownership.md": (s) => `${s}\n${LONG_AR}\n`, "ROADMAP.md": (s) => `${s}- ${LONG_AR}\n` },
    prBody: body({ types: ["data-migration"], docs: ["docs/data-ownership.md", "ROADMAP.md"] }),
  }));
});

test("PASS: internal fix with a specific, bounded exemption (ledger skipped by policy)", () => {
  ok(scenario({
    change: { "src/a.ts": "export const a = 1; // renamed local variable only\n" },
    prBody: body({ types: ["internal"], exempt: "Renames a private local variable inside src/a.ts; no exported symbol, contract, event, schema, configuration or runtime behaviour changes." }),
  }));
});

test("PASS: owner override with a ledger entry naming the PR", () => {
  ok(scenario({
    change: {
      "db/0002.sql": "x",
      "docs/governance/DOC_GATE_OVERRIDES.md": (s) => `${s}- PR #7 — approved by owner on 2026-12-06: emergency rollback of migration 0002, documentation restored in the same rollback window, expires 2026-12-07.\n`,
    },
    labels: "doc-gate-override", actor: "owner",
    prBody: body({ types: ["data-migration"] }),
  }));
});

// ── rejected ─────────────────────────────────────────────────────────
test("FAIL: code change with no declaration block", () => {
  fails(scenario({ change: { "src/a.ts": "x", "ROADMAP.md": (s) => `${s}- ${LONG}\n` } }), /doc-gate:begin/);
});

test("FAIL: event contract changed but only an unrelated markdown file updated", () => {
  fails(scenario({
    change: { "contracts/events/move.identity.linked.v1.schema.json": "{}", "README.md": `# Readme\n\n${LONG}\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["contract-event"], docs: ["README.md", "ROADMAP.md"] }),
  }), /catalog/);
});

test("FAIL: catalog updated but does not name the changed event (relevance)", () => {
  fails(scenario({
    change: {
      "contracts/events/move.identity.linked.v1.schema.json": "{}",
      "docs/event-catalog.md": (s) => `${s}\n${LONG}\n`,
      "ROADMAP.md": (s) => `${s}- ${LONG}\n`,
    },
    prBody: body({ types: ["contract-event"], docs: ["docs/event-catalog.md", "ROADMAP.md"] }),
  }), /move\.identity\.linked/);
});

test("FAIL: whitespace / filler-only documentation edit (formal gaming)", () => {
  fails(scenario({
    change: { "db/0002.sql": "x", "docs/data-ownership.md": (s) => `${s}\n\nTODO\n\nupdated docs\n| --- | --- |\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["data-migration"], docs: ["docs/data-ownership.md", "ROADMAP.md"] }),
  }), /شكلي/);
});

test("FAIL: hidden HTML comment added to a document (formal gaming)", () => {
  fails(scenario({
    change: { "db/0002.sql": "x", "docs/data-ownership.md": (s) => `${s}<!-- ${LONG} -->\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["data-migration"], docs: ["docs/data-ownership.md", "ROADMAP.md"] }),
  }), /شكلي/);
});

test("FAIL: reordering existing lines is not new documentation (formal gaming)", () => {
  fails(scenario({
    change: { "src/a.ts": "x", "docs/capabilities/identity.md": "# Identity\n\nLine three\nLine one\nLine two\n", "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["product-behavior"], docs: ["docs/capabilities/identity.md", "ROADMAP.md"] }),
  }), /capability/);
});

test("FAIL: migration changed but not declared", () => {
  fails(scenario({
    change: { "db/0002.sql": "x", "src/a.ts": "y", "docs/capabilities/identity.md": (s) => `${s}${LONG}\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["product-behavior"], docs: ["docs/capabilities/identity.md", "ROADMAP.md"] }),
  }), /data-migration/);
});

test("FAIL: exemption for a non-exemptable category", () => {
  fails(scenario({
    change: { "db/0002.sql": "x" },
    prBody: body({ types: ["data-migration"], exempt: "This migration only adds a column that nobody reads yet so it does not need any documentation at all." }),
  }), /Doc-Exempt غير مسموح/);
});

test("FAIL: generic exemption text", () => {
  fails(scenario({ change: { "src/a.ts": "x" }, prBody: body({ types: ["internal"], exempt: "n/a" }) }), /عام أو قصير/);
});

test("FAIL: internal declared without any exemption justification", () => {
  fails(scenario({ change: { "src/a.ts": "x", "ROADMAP.md": (s) => `${s}- ${LONG}\n` }, prBody: body({ types: ["internal"], docs: ["ROADMAP.md"] }) }), /Doc-Exempt/);
});

test("FAIL: exemption beyond the size limit", () => {
  const change = {};
  for (let i = 0; i < 5; i++) change[`src/f${i}.ts`] = "x\n";
  fails(scenario({ change, prBody: body({ types: ["internal"], exempt: "Pure mechanical formatting of five private files; no exported symbol, contract, event, schema or behaviour changes anywhere." }) }), /محدود/);
});

test("FAIL: Docs-Updated lists a file that did not change, or omits a used one", () => {
  fails(scenario({
    change: { "db/0002.sql": "x", "docs/data-ownership.md": (s) => `${s}${LONG}\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` },
    prBody: body({ types: ["data-migration"], docs: ["docs/event-catalog.md", "ROADMAP.md"] }),
  }), /لم يتغيّر[\s\S]*غير مذكورة/);
});

test("FAIL: declaration promises documentation in a later PR (English and Arabic)", () => {
  const change = { "db/0002.sql": "x", "docs/data-ownership.md": (s) => `${s}${LONG}\n`, "ROADMAP.md": (s) => `${s}- ${LONG}\n` };
  const docs = ["docs/data-ownership.md", "ROADMAP.md"];
  fails(scenario({ change, prBody: body({ types: ["data-migration"], docs, rationale: "full docs will be added in a follow-up PR after merge" }) }), /تأجيل/);
  fails(scenario({ change, prBody: body({ types: ["data-migration"], docs, rationale: "سيتم توثيق السلوك الكامل في دفعة قادمة بعد الدمج" }) }), /تأجيل/);
});

test("FAIL: unknown or detection-only Change-Type", () => {
  fails(scenario({ change: { "src/a.ts": "x" }, prBody: body({ types: ["whatever"] }) }), /غير معروف/);
  fails(scenario({ change: { "src/a.ts": "x" }, prBody: body({ types: ["code"] }) }), /كشف فقط/);
});

test("FAIL: override label applied by someone who is not an approver", () => {
  fails(scenario({
    change: { "db/0002.sql": "x", "docs/governance/DOC_GATE_OVERRIDES.md": (s) => `${s}- PR #7 — approved by me myself because I want to merge quickly without docs today please.\n` },
    labels: "doc-gate-override", actor: "intruder", prBody: body({ types: ["data-migration"] }),
  }), /المعتمدين/);
});

test("FAIL: approver override without a ledger entry in the same PR", () => {
  fails(scenario({ change: { "db/0002.sql": "x" }, labels: "doc-gate-override", actor: "owner", prBody: body({ types: ["data-migration"] }) }), /DOC_GATE_OVERRIDES/);
});

test("FAIL: missing ledger update for a documented behaviour change", () => {
  fails(scenario({
    change: { "src/a.ts": "x", "docs/capabilities/identity.md": (s) => `${s}${LONG}\n` },
    prBody: body({ types: ["product-behavior"], docs: ["docs/capabilities/identity.md"] }),
  }), /ledger/);
});

test("CONFIG: engine/policy version mismatch fails closed (exit 2)", () => {
  const r = scenario({ change: { "src/a.ts": "x" }, policy: { ...FIXTURE_POLICY, engineVersion: "0.0.0" } });
  assert.equal(r.code, 2, r.out);
});

test("CONFIG: no base revision fails closed (exit 2)", () => {
  const r = spawnSync(process.execPath, [ENGINE, "--repo-dir", HERE], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
});

// ── the repository's real policy ─────────────────────────────────────
const REAL_POLICY_PATH = join(HERE, "policy.json");
const REAL = existsSync(REAL_POLICY_PATH) ? JSON.parse(readFileSync(REAL_POLICY_PATH, "utf8")) : null;

test("policy.json: integrity", { skip: !REAL && "no policy.json next to the engine" }, () => {
  assert.equal(REAL.engineVersion, ENGINE_VERSION, "engineVersion must match the engine");
  const ids = new Set(REAL.categories.map((c) => c.id));
  assert.equal(ids.size, REAL.categories.length, "duplicate category id");
  assert.ok(ids.has(REAL.defaultCategory), "defaultCategory must exist");
  for (const c of REAL.categories) {
    for (const r of c.resolvesTo ?? []) assert.ok(ids.has(r), `${c.id}.resolvesTo -> unknown ${r}`);
    for (const g of c.requires ?? []) assert.ok((Array.isArray(g) ? g : g.paths).length > 0, `${c.id} has an empty requirement group`);
    if (c.exemptable) assert.ok(!["contract-api", "contract-event", "data-migration", "security", "architecture", "ops-deploy"].includes(c.id), `${c.id} must never be exemptable`);
    for (const g of c.requires ?? []) {
      const globs = Array.isArray(g) ? g : g.paths;
      assert.ok(!globs.some((x) => x === "**/*.md" || x === "**"), `${c.id}: a requirement that accepts any markdown file is not a requirement`);
    }
  }
  assert.ok(REAL.override?.approvers?.length > 0 && REAL.override.ledger, "override must name approvers and a ledger");
  assert.ok((REAL.examples ?? []).length >= 3, "policy must declare at least 3 examples");
});

for (const ex of REAL?.examples ?? []) {
  test(`policy.json example: ${ex.name}`, () => {
    const base = { ...BASE_FILES, ...(ex.base ?? {}) };
    const change = {};
    for (const [p, v] of Object.entries(ex.change)) change[p] = v.append ? (s) => `${s}\n${v.append}\n` : v;
    const r = scenario({ base, change, policy: REAL, prBody: body(ex.declaration ?? {}), labels: ex.labels ?? "", actor: ex.actor ?? "" });
    if (ex.expect === "pass") ok(r); else fails(r, ex.match ? new RegExp(ex.match) : undefined);
  });
}
