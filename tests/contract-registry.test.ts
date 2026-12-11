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
        entry(reg, "POST /v1/access/check").parties[0].evidence = [];
        delete entry(reg, "core.identity.verified.v1").parties.find((p: { repo: string }) => p.repo === "wasla-trust").note;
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
});
