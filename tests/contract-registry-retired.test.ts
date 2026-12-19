/**
 * Retired contract surfaces (docs/governance/CONTRACT_REGISTRY.md §5).
 *
 * An owner-decided removal passes R-2/R-3 only when a `retired` entry matches
 * it exactly; anything unlisted still fails, a consumer that still references a
 * retired surface fails (no waiver), and an entry that records no real removal
 * fails, so the list cannot pre-authorise one.
 *
 * Each case runs the real gate on a throw-away git copy of this tree with a
 * synthetic probe contract (`core.retire.probe.v1`), so the base revision is a
 * real commit and nothing depends on this repository's own history. The last
 * cases mutate the matcher in that copy and show the tests above notice.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM shared with scripts/, deliberately not TypeScript.
import { at, retiredCover, retiredShapeErrors } from "../scripts/lib/contract-retire.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROBE = "core.retire.probe.v1";
const PROBE_FILE = `contracts/events/${PROBE}.schema.json`;
const PROBE_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: `https://contracts.wasla/events/${PROBE}.schema.json`,
  title: "core.retire.probe v1",
  description: "Synthetic contract for the retirement tests.",
  type: "object",
  additionalProperties: false,
  required: ["a", "b"],
  properties: { a: { type: "string" }, b: { type: "string" }, kind: { enum: ["x", "y"] } },
};
const PROBE_ENTRY = {
  id: PROBE,
  kind: "event",
  file: PROBE_FILE,
  owner: "wasla-core",
  version: "v1",
  compatibility: "Additive optional fields only within v1 (R-2/R-3).",
  parties: [
    { repo: "wasla-core", role: "producer", status: "planned", evidence: [], tests: [], note: "synthetic probe, never emitted" },
    { repo: "wasla-market", role: "consumer", status: "planned", evidence: [], tests: [], note: "synthetic probe consumer" },
  ],
};
const DECISION = { decision: "owner directive 2026-12-19 §6.2", date: "2026-12-19", pr: "waslah-app/core#179" };

type Registry = { contracts: { id: string }[]; retired?: Record<string, unknown>[] } & Record<string, unknown>;
type Tree = { dir: string; base: string; registry: () => Registry; write: (r: Registry) => void; schema: (s: unknown | null) => void };

const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function git(dir: string, ...a: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();
}

function gate(dir: string, args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [join(dir, "scripts/check-contract-registry.mjs"), ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

/** A git copy of the tree whose base commit publishes the probe contract. */
function tree(): Tree {
  const dir = mkdtempSync(join(tmpdir(), "retire-"));
  made.push(dir);
  for (const p of ["scripts", "contracts", "src", "docs/governance/CONTRACT_REGISTRY.md", "tests/support/openapi.ts"]) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    cpSync(join(root, p), join(dir, p), { recursive: true });
  }
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"));
  const file = join(dir, "contracts/registry.json");
  const registry = (): Registry => JSON.parse(readFileSync(file, "utf8"));
  const write = (r: Registry) => writeFileSync(file, `${JSON.stringify(r, null, 2)}\n`);
  const schema = (s: unknown | null) => {
    if (s === null) rmSync(join(dir, PROBE_FILE));
    else writeFileSync(join(dir, PROBE_FILE), `${JSON.stringify(s, null, 2)}\n`);
  };
  const r = registry();
  r.contracts.push(PROBE_ENTRY);
  r.retired = []; // the copy proves only the probe's retirements
  write(r);
  schema(PROBE_SCHEMA);
  gate(dir, ["--write"]);
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD"), registry, write, schema };
}

/** Removes the probe contract; `retire` adds the matching retired entry. */
function removeProbe(t: Tree, retire: boolean) {
  const r = t.registry();
  r.contracts = r.contracts.filter((e) => e.id !== PROBE);
  if (retire) r.retired = [{ kind: "contract", id: PROBE, ...DECISION, since: t.base }];
  t.write(r);
  t.schema(null);
  gate(t.dir, ["--write"]);
}

const PB = "/properties/b";
const ENUM = "/properties/kind/enum";

/** Narrows the probe: drops property b and enum value "y" (plus `extraEnum`). */
function narrowProbe(t: Tree, retired: Record<string, unknown>[], extraEnum: string[] = []) {
  const { b: _b, ...props } = PROBE_SCHEMA.properties;
  t.schema({ ...PROBE_SCHEMA, required: ["a"], properties: { ...props, kind: { enum: ["x", ...extraEnum] } } });
  const r = t.registry();
  r.retired = retired.map((e) => ({ id: PROBE, ...DECISION, since: t.base, ...e }));
  t.write(r);
  gate(t.dir, ["--write"]);
}

function consumers(files: Record<string, string>): string {
  const repos = mkdtempSync(join(tmpdir(), "retire-repos-"));
  made.push(repos);
  for (const repo of ["wasla-market", "wasla-move-pro", "wasla-trust", "wasla-tools"]) mkdirSync(join(repos, repo, "src"), { recursive: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repos, f)), { recursive: true });
    writeFileSync(join(repos, f), text);
  }
  return repos;
}

function mutateMatcher(t: Tree, body: string) {
  const lib = join(t.dir, "scripts/lib/contract-retire.mjs");
  const head = "export function retiredCover(retired, id, finding, before, after) {";
  const src = readFileSync(lib, "utf8");
  expect(src).toContain(head);
  writeFileSync(lib, src.replace(head, `${head}\n  ${body}`));
}

describe("retired contract surfaces", () => {
  it("an unlisted removal of a consumed contract still fails C1", () => {
    const t = tree();
    removeProbe(t, false);
    // A retired entry for another surface must not excuse this one.
    const reg = t.registry();
    reg.retired = [{ kind: "property", id: "core.money.credited.v1", pointer: "/properties/currency", ...DECISION, since: t.base }];
    t.write(reg);
    const r = gate(t.dir, ["--base", t.base]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`C1 ${PROBE}: removed, but consumed by wasla-market`);
  });

  it("a removal that matches a retired entry passes C1 and R1", () => {
    const t = tree();
    removeProbe(t, true);
    const r = gate(t.dir, ["--base", t.base]);
    expect(r.out).toContain(`${PROBE} (retired)`);
    expect(r.out).not.toMatch(/C1 |R0 |R1 /);
    expect(r.code).toBe(0);
  });

  it("a narrowing passes only when every removed property and enum value is listed", () => {
    const listed = tree();
    narrowProbe(listed, [{ kind: "property", pointer: PB }, { kind: "enum-value", pointer: ENUM, value: "y" }]);
    const ok = gate(listed.dir, ["--base", listed.base]);
    expect(ok.out).toContain(`${PROBE} (retired: 3)`); // b removed, b no longer required, enum
    expect(ok.code).toBe(0);

    const partial = tree();
    narrowProbe(partial, [{ kind: "property", pointer: PB }]);
    const bad = gate(partial.dir, ["--base", partial.base]);
    expect(bad.code).toBe(1);
    expect(bad.out).toContain(`C1 ${PROBE}: breaking change for wasla-market: ${ENUM} changed`);
    expect(bad.out).not.toContain(`${PB} removed`);
  });

  it("an enum entry is exact: a value added in the same change is still breaking", () => {
    const t = tree();
    narrowProbe(t, [{ kind: "property", pointer: PB }, { kind: "enum-value", pointer: ENUM, value: "y" }], ["z"]);
    const r = gate(t.dir, ["--base", t.base]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`C1 ${PROBE}: breaking change for wasla-market: ${ENUM} changed`);
  });

  it("R2: a consumer that still references a retired surface fails, with no waiver", () => {
    const t = tree();
    removeProbe(t, true);
    const repos = consumers({
      "wasla-market/src/probe.ts": 'export const T = "core.retire.probe";\n',
      // Applied migrations are history and cannot be edited: excluded by class.
      "wasla-move-pro/supabase/migrations/20261201000000_probe.sql": "-- core.retire.probe\n",
    });
    const r = gate(t.dir, ["--base", t.base, "--repos", repos]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(`R2 retired ${PROBE}: still referenced in wasla-market:src/probe.ts`);
    expect(r.out).not.toContain("R2 retired core.retire.probe.v1: still referenced in wasla-move-pro");
  });

  it("R2 for a narrowing: a file naming the contract and the retired property fails", () => {
    const t = tree();
    narrowProbe(t, [{ kind: "property", pointer: PB }, { kind: "enum-value", pointer: ENUM, value: "y" }]);
    const repos = consumers({
      "wasla-trust/src/uses-b.ts": 'on("core.retire.probe", (e) => e.b);\n',
      "wasla-trust/src/uses-y.ts": 'on("core.retire.probe", (e) => e.kind === "y");\n',
      "wasla-trust/src/unrelated.ts": "const b = 1; // no probe reference\n",
    });
    const r = gate(t.dir, ["--base", t.base, "--repos", repos]);
    expect(r.out).toContain(`R2 retired ${PROBE} ${PB}: still referenced in wasla-trust:src/uses-b.ts`);
    expect(r.out).toContain(`R2 retired ${PROBE} ${ENUM} "y": still referenced in wasla-trust:src/uses-y.ts`);
    expect(r.out).not.toContain("wasla-trust:src/unrelated.ts");
  });

  it("X3: a vendored copy one retirement behind passes with a waiver only when the retirement is listed", () => {
    const VPATH = "vendor/core.retire.probe.v1.schema.json";
    const copy = `${JSON.stringify(PROBE_SCHEMA, null, 2)}\n`; // the base revision, byte for byte
    const run = (retired: Record<string, unknown>[]) => {
      const t = tree();
      narrowProbe(t, retired);
      const r = t.registry();
      r.vendored = [{ repo: "wasla-trust", path: VPATH, core: PROBE_FILE }];
      r.waivers = [
        {
          kind: "vendored",
          repo: "wasla-trust",
          path: VPATH,
          coreSha: t.base,
          reason: "the consumer re-vendors from the merge commit of this retirement right after it lands",
          expires: new Date(Date.now() + 7 * 86400_000).toISOString().slice(0, 10),
        },
      ];
      t.write(r);
      return gate(t.dir, ["--base", t.base, "--repos", consumers({ [`wasla-trust/${VPATH}`]: copy })]).out;
    };
    const listed = run([{ kind: "property", pointer: PB }, { kind: "enum-value", pointer: ENUM, value: "y" }]);
    expect(listed).not.toContain(`X3 wasla-trust:${VPATH}`);
    expect(listed).not.toContain("waiver[0]");
    const unlisted = run([{ kind: "property", pointer: PB }]);
    expect(unlisted).toContain(`X3 wasla-trust:${VPATH} is behind a BREAKING Core change`);
    expect(unlisted).toContain(`${ENUM} changed`);
  });

  it("an entry that records no removal fails: still published, never existed, or not removed", () => {
    const t = tree();
    const r0 = t.registry();
    r0.retired = [
      { kind: "contract", id: "core.money.credited.v1", ...DECISION, since: t.base }, // still published
      { kind: "contract", id: "core.never.existed.v1", ...DECISION, since: t.base }, // never existed
      { kind: "property", id: PROBE, pointer: "/properties/a", ...DECISION, since: t.base }, // not removed
      { kind: "enum-value", id: PROBE, pointer: ENUM, value: "x", ...DECISION, since: t.base }, // still in the enum
    ];
    t.write(r0);
    const r = gate(t.dir, ["--base", t.base]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("R0 retired[0] contract core.money.credited.v1: still in contracts[]");
    expect(r.out).toContain("R1 retired[0] contract core.money.credited.v1: does not record a removal — the contract is still published");
    expect(r.out).toContain("R1 retired[1] contract core.never.existed.v1: does not record a removal — the contract did not exist at");
    expect(r.out).toContain(`R1 retired[2] property ${PROBE} /properties/a: does not record a removal — /properties/a was not removed`);
    expect(r.out).toContain(`R1 retired[3] enum-value ${PROBE} ${ENUM} "x": does not record a removal — "x" is still in ${ENUM}`);
  });

  it("R0: a malformed entry is refused", () => {
    expect(
      retiredShapeErrors([{ kind: "field", id: "", decision: "x", date: "today", pr: "#1", since: "abc" }], new Set()).join("\n"),
    ).toMatch(/kind must be[\s\S]*id \(event[\s\S]*decision must[\s\S]*date must[\s\S]*pr must[\s\S]*since must/);
    expect(retiredShapeErrors([{ kind: "property", id: "E", ...DECISION, since: "0".repeat(40), pointer: "/x" }], new Set())).toContain(
      "R0 retired[0] property E /x: a property pointer ends in /properties/<name>",
    );
  });

  it("matcher units: exact paths, media-type keys, enum subtraction", () => {
    const op = { responses: { "200": { content: { "application/json": { schema: { properties: { r: { enum: ["a", "b"] } } } } } } } };
    expect(at(op, "/responses/200/content/application/json/schema/properties/r/enum")).toEqual(["a", "b"]);
    const p = "/responses/200/content/application/json/schema/properties/r/enum";
    const retired = [{ kind: "enum-value", id: "GET /x", pointer: p, value: "b" }];
    const after = structuredClone(op);
    after.responses["200"].content["application/json"].schema.properties.r.enum = ["a"];
    expect(retiredCover(retired, "GET /x", `${p} changed`, op, after)).toEqual([0]);
    expect(retiredCover(retired, "GET /y", `${p} changed`, op, after)).toEqual([]); // other contract
    after.responses["200"].content["application/json"].schema.properties.r.enum = ["c"];
    expect(retiredCover(retired, "GET /x", `${p} changed`, op, after)).toEqual([]); // not a pure subtraction
    expect(retiredCover([{ kind: "contract", id: "GET /x" }], "GET /x", "contract removed", op, undefined)).toEqual([0]);
    expect(retiredCover([{ kind: "contract", id: "GET /x" }], "GET /x", "/responses/200 removed", op, after)).toEqual([]);
  });

  describe("mutation proof: the tests above notice a broken matcher", () => {
    it("matcher dropped (never matches) ⇒ the listed removal fails C1", () => {
      const t = tree();
      mutateMatcher(t, "return [];");
      removeProbe(t, true);
      const r = gate(t.dir, ["--base", t.base]);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`C1 ${PROBE}: removed, but consumed by wasla-market`);
    });

    it("matcher always matches ⇒ the unlisted removal and the partial narrowing pass", () => {
      const removal = tree();
      mutateMatcher(removal, "return retired.length ? [0] : [];");
      removeProbe(removal, false);
      const r = removal.registry();
      // Any entry at all, for some other surface, would then excuse the removal.
      r.retired = [{ kind: "contract", id: "core.other.v1", ...DECISION, since: removal.base }];
      removal.write(r);
      expect(gate(removal.dir, ["--base", removal.base]).out).not.toContain(`C1 ${PROBE}`);

      const partial = tree();
      mutateMatcher(partial, "return retired.length ? [0] : [];");
      narrowProbe(partial, [{ kind: "property", pointer: PB }]);
      expect(gate(partial.dir, ["--base", partial.base]).out).not.toContain(`C1 ${PROBE}`);
    });
  });
});
