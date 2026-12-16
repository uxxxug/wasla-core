/**
 * The contract-registry gate must fail on the drifts it exists to catch.
 * Each case mutates a copy of the real registry (or a synthetic consumer
 * checkout) and asserts the specific diagnostic, so a gate that silently
 * passes everything cannot stay green.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error - plain ESM shared with scripts/, deliberately not TypeScript.
import { classify, operationsOf } from "../scripts/lib/contract-compat.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts/check-contract-registry.mjs");
const registry = JSON.parse(readFileSync(join(root, "contracts/registry.json"), "utf8"));

function run(args: string[]): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [script, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}
function withRegistry(mutate: (r: typeof registry) => void): string[] {
  const copy = structuredClone(registry);
  mutate(copy);
  const dir = mkdtempSync(join(tmpdir(), "registry-"));
  const file = join(dir, "registry.json");
  writeFileSync(file, JSON.stringify(copy));
  return ["--registry", file];
}
const entry = (r: typeof registry, id: string) => r.contracts.find((e: { id: string }) => e.id === id);

describe("contract registry gate", () => {
  it("passes on the committed registry (local checks)", () => {
    const r = run([]);
    expect(r.out).toContain("local checks");
    expect(r.code).toBe(0);
  });

  it("fails when a published contract has no registry entry", () => {
    const r = run(withRegistry((reg) => (reg.contracts = reg.contracts.filter((e: { id: string }) => e.id !== "POST /v1/payment-authorizations"))));
    expect(r.code).toBe(1);
    expect(r.out).toContain("L1 contract not in registry: POST /v1/payment-authorizations");
  });

  it("fails when an entry names a contract that does not exist", () => {
    const r = run(withRegistry((reg) => reg.contracts.push({ ...entry(reg, "core.money.credited.v1"), id: "core.money.debited.v1" })));
    expect(r.out).toContain("L1 registry entry names no published contract: core.money.debited.v1");
  });

  it("fails when an implemented party lists no evidence, or a gap has no note", () => {
    const r = run(
      withRegistry((reg) => {
        // A Market consumer that is implemented in production (store-owner directory).
        entry(reg, "GET /v1/identities/{identity_id}").parties.find((p: { repo: string }) => p.repo === "wasla-market").evidence = [];
        // A gap declared without saying what is missing.
        const trust = entry(reg, "core.identity.verified.v1").parties.find((p: { repo: string }) => p.repo === "wasla-trust");
        trust.status = "simulated";
        delete trust.note;
      }),
    );
    expect(r.out).toContain('wasla-market is "implemented" but lists no evidence path');
    expect(r.out).toContain("status simulated needs a note");
  });

  it("fails when the generated table in CONTRACT_REGISTRY.md is stale", () => {
    const r = run(withRegistry((reg) => (entry(reg, "core.money.credited.v1").version = "v9")));
    expect(r.out).toContain("§2 table is stale");
  });

  it("cross-repo: fails on an undeclared consumer, a stale evidence path, and a drifted vendored copy", () => {
    const repos = mkdtempSync(join(tmpdir(), "repos-"));
    for (const repo of ["wasla-market", "wasla-move-pro", "wasla-trust", "wasla-tools"]) mkdirSync(join(repos, repo, "src"), { recursive: true });
    // Undeclared: Trust starts calling the payment API without registering.
    writeFileSync(join(repos, "wasla-trust/src/pay.ts"), 'await fetch(`${core}/v1/payment-authorizations/${id}/capture`, { method: "POST" });\n');
    // Vendored copy that drifted from Core.
    mkdirSync(join(repos, "wasla-tools/schemas"), { recursive: true });
    cpSync(join(root, "contracts/tools/tool-record.v1.schema.json"), join(repos, "wasla-tools/schemas/tool-record.v1.schema.json"));
    writeFileSync(join(repos, "wasla-tools/schemas/tool-manifest.v1.schema.json"), "{}\n");
    const r = run(["--repos", repos]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("X2 POST /v1/payment-authorizations/{authorization_id}/capture: undeclared source reference in wasla-trust:src/pay.ts");
    expect(r.out).toMatch(/X1 POST \/v1\/access\/check: wasla-market:packages\/core-client\/src\/client\.ts is listed but does not exist/);
    expect(r.out).toContain("X3 wasla-tools:schemas/tool-manifest.v1.schema.json differs from Core");
    expect(r.out).not.toContain("X3 wasla-tools:schemas/tool-record.v1.schema.json");
  });

  it("L4: Core's own producer/consumer claims are checked against src/", () => {
    const r = run(
      withRegistry((reg) => {
        // Core does emit core.identity.verified; claiming it is only planned is false.
        Object.assign(entry(reg, "core.identity.verified.v1").parties[0], { status: "planned", note: "pretend" });
        // Core does consume move.job.completed; dropping the party hides a consumer.
        entry(reg, "move.job.completed.v1").parties = entry(reg, "move.job.completed.v1").parties.filter(
          (p: { repo: string }) => p.repo !== "wasla-core",
        );
      }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain('L4 core.identity.verified.v1: src/ emits "core.identity.verified" but the wasla-core producer is "planned"');
    expect(r.out).toContain('L4 move.job.completed.v1: Core consumes "move.job.completed" (normalize.ts + app.ts) but the registry has no implemented wasla-core consumer');
  });

  it("waivers must be narrow, reasoned and time-boxed", () => {
    const r = run(
      withRegistry((reg) => {
        reg.waivers = [
          { kind: "pin", repo: "wasla-market", coreSha: "abc", reason: "because", expires: "2999-01-01" },
          { kind: "vendored", repo: "wasla-tools", coreSha: "0".repeat(40), reason: "x", expires: "2000-01-01" },
        ];
      }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("coreSha must be the full 40-hex Core commit");
    expect(r.out).toContain("reason must say why");
    expect(r.out).toContain("is more than 30 days out");
    expect(r.out).toContain("list the contracts the stale pin is excused for");
    expect(r.out).toContain("expired on 2000-01-01");
    expect(r.out).toContain("path of the vendored copy is required");
  });

  it("a path-text match is an ignored reference, not a planned consumer (review on #145)", () => {
    // GET /v1/plans only matched the text of POST /v1/plans in a Move Pro migration
    // comment. Declaring it as a "planned" party would turn the registry into a way to
    // silence X2; it must be an ignoreReferences entry with a reason instead.
    const plans = entry(registry, "GET /v1/plans");
    expect(plans.parties.some((p: { repo: string }) => p.repo === "wasla-move-pro")).toBe(false);
    const ig = plans.ignoreReferences.find((i: { repo: string }) => i.repo === "wasla-move-pro");
    expect(ig?.path).toBe("supabase/migrations/20261224100000_wr_91_provider_subscriptions.sql");
    expect(ig?.reason.length).toBeGreaterThan(10);
    // The real intent (create plan) stays declared as planned.
    const create = entry(registry, "POST /v1/plans");
    expect(create.parties.find((p: { repo: string }) => p.repo === "wasla-move-pro")?.status).toBe("planned");
    expect(create.parties[0].note).not.toContain("X1 fails until then");
  });

  it("an ignored reference without a reason is refused", () => {
    const r = run(
      withRegistry((reg) => {
        entry(reg, "GET /v1/plans").ignoreReferences[0].reason = "";
      }),
    );
    expect(r.code).toBe(1);
    expect(r.out).toContain("ignored reference wasla-move-pro:supabase/migrations/20261224100000_wr_91_provider_subscriptions.sql needs a reason");
  });

  it("C1 compatibility: against its own base the committed tree is compatible", () => {
    const r = run(["--base", "HEAD"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("no contract changed");
  });

  it("C1 classification: only optional additions are additive", () => {
    const before = { type: "object", required: ["a"], properties: { a: { type: "string" }, b: { enum: ["x"] } } };
    expect(classify(before, { ...before, description: "edited" })).toEqual({ breaking: [], additive: [] });
    expect(classify(before, { ...before, properties: { ...before.properties, c: { type: "string" } } })).toEqual({
      breaking: [],
      additive: ["/properties/c added (optional)"],
    });
    const required = classify(before, { ...before, required: ["a", "c"], properties: { ...before.properties, c: { type: "string" } } });
    expect(required.breaking).toContain("/properties/c added as required");
    expect(classify(before, { ...before, properties: { a: before.properties.a } }).breaking).toContain("/properties/b removed");
    expect(classify(before, { ...before, properties: { ...before.properties, b: { enum: ["x", "y"] } } }).breaking).toEqual([
      "/properties/b/enum changed",
    ]);
    expect(classify(before, { ...before, properties: { ...before.properties, a: { type: "integer" } } }).breaking).toEqual([
      "/properties/a/type changed",
    ]);
    expect(classify(before, { ...before, properties: { ...before.properties, a: { type: "string", maxLength: 3 } } }).breaking).toEqual([
      "/properties/a/maxLength added",
    ]);
  });

  it("C1 classification: HTTP operations are compared one by one with $refs resolved", async () => {
    const doc = (extra: string) => `openapi: 3.1.0
paths:
  /v1/a:
    get:
      summary: A
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { $ref: "#/components/schemas/A" }
  /v1/b:
    post:
      summary: B
      responses:
        "204": { description: done }
components:
  schemas:
    A:
      type: object
      required: [id]
      properties:
        id: { type: string }
${extra}`;
    const before = await operationsOf(doc(""));
    const additive = await operationsOf(doc("        note: { type: string }\n"));
    expect(classify(before.get("GET /v1/a"), additive.get("GET /v1/a"))).toEqual({
      breaking: [],
      additive: ["/responses/200/content/application/json/schema/properties/note added (optional)"],
    });
    // The component change reaches GET /v1/a only; POST /v1/b is untouched.
    expect(classify(before.get("POST /v1/b"), additive.get("POST /v1/b"))).toEqual({ breaking: [], additive: [] });
  });

  it("cross-repo: fails on an undeclared vendored copy and on a Tools pin that lies about its files", () => {
    const repos = mkdtempSync(join(tmpdir(), "repos-"));
    for (const repo of ["wasla-market", "wasla-move-pro", "wasla-trust", "wasla-tools"]) mkdirSync(join(repos, repo, "src"), { recursive: true });
    // Market copies a Core schema without declaring it.
    cpSync(join(root, "contracts/events/core.fulfillment.created.v1.schema.json"), join(repos, "wasla-market/src/fulfillment-created.json"));
    mkdirSync(join(repos, "wasla-tools/schemas"), { recursive: true });
    for (const f of ["tool-manifest.v1.schema.json", "tool-record.v1.schema.json"]) {
      cpSync(join(root, "contracts/tools", f), join(repos, "wasla-tools/schemas", f));
    }
    const pin = {
      source: "uxxxug/wasla-core",
      commit: "5007a1aac93a24c71c84296ace37772cb0335954",
      path: "contracts/tools/",
      files: { "tool-manifest.v1.schema.json": `sha256:${"0".repeat(64)}` },
    };
    writeFileSync(join(repos, "wasla-tools/schemas/PIN.json"), JSON.stringify(pin));
    const r = run(["--repos", repos]);
    expect(r.code).toBe(1);
    expect(r.out).toContain(
      "X3 undeclared vendored copy of Core contracts/events/core.fulfillment.created.v1.schema.json at wasla-market:src/fulfillment-created.json",
    );
    expect(r.out).toContain("X3 wasla-tools:schemas/PIN.json records sha256:00000000000");
  });
});
