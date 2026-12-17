#!/usr/bin/env node
/**
 * Image pin gate for what the host bundle runs.
 *
 * A tag (`postgres:17`, `caddy:2`, `node:26-bookworm-slim`) is a pointer the
 * registry can move: the image a host pulls tomorrow is not the one CI ran
 * today. Every third-party image in `deploy/compose.yaml` and every `FROM` in
 * `Dockerfile` must name a full `@sha256:<64 hex>` digest. The tag may stay
 * in front of the digest for the reader; the digest is what is pulled.
 *
 * Exempt, and only these: a `FROM <stage>` that names an earlier build stage
 * of the same Dockerfile, and the image CORE builds itself (`${CORE_IMAGE…}`).
 *
 *   node scripts/check-image-pins.mjs [--self-test] [file…]
 *
 * Standard library only. An `image:` or `FROM` line the parser cannot read is a
 * problem, never a pass.
 */
import { readFileSync } from "node:fs";

const DIGEST = /@sha256:[0-9a-f]{64}$/;
const SELF_BUILT = /^\$\{CORE_IMAGE(:-[^}]*)?\}$/;

export function composeProblems(text, file = "compose") {
  const problems = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\s+#.*$/, "");
    const m = line.match(/^\s+image:\s*(.*)$/);
    if (!m) return;
    const ref = m[1].trim().replace(/^["']|["']$/g, "");
    if (!ref) problems.push(`${file}:${i + 1}: empty image`);
    else if (SELF_BUILT.test(ref)) return;
    else if (!DIGEST.test(ref)) problems.push(`${file}:${i + 1}: ${ref} is not pinned by @sha256 digest`);
  });
  return problems;
}

export function dockerfileProblems(text, file = "Dockerfile") {
  const problems = [];
  const stages = new Set();
  text.split("\n").forEach((raw, i) => {
    const m = raw.match(/^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i);
    if (!/^\s*FROM\s/i.test(raw)) return;
    if (!m) {
      problems.push(`${file}:${i + 1}: unreadable FROM line`);
      return;
    }
    const [, ref, alias] = m;
    if (!stages.has(ref.toLowerCase()) && !DIGEST.test(ref)) {
      problems.push(`${file}:${i + 1}: ${ref} is not pinned by @sha256 digest`);
    }
    if (alias) stages.add(alias.toLowerCase());
  });
  return problems;
}

function check(file) {
  const text = readFileSync(file, "utf8");
  return /(^|\/)Dockerfile[^/]*$/.test(file) ? dockerfileProblems(text, file) : composeProblems(text, file);
}

function selfTest() {
  const D = "@sha256:" + "a".repeat(64);
  const cases = [
    ["compose tag only", composeProblems("services:\n  db:\n    image: postgres:17\n").length, 1],
    ["compose quoted tag", composeProblems('services:\n  db:\n    image: "caddy:2"\n').length, 1],
    ["compose short digest", composeProblems("    image: postgres:17@sha256:abc\n").length, 1],
    ["compose pinned", composeProblems(`    image: postgres:17${D}\n`).length, 0],
    ["compose self-built", composeProblems("    image: ${CORE_IMAGE:-wasla-core:local}\n").length, 0],
    ["compose empty", composeProblems("    image:\n").length, 1],
    ["FROM tag", dockerfileProblems("FROM node:26-bookworm-slim\n").length, 1],
    ["FROM pinned + stage", dockerfileProblems(`FROM node:26${D} AS build\nFROM build\n`).length, 0],
    ["FROM unknown stage", dockerfileProblems(`FROM node:26${D} AS build\nFROM builder\n`).length, 1],
    ["FROM platform pinned", dockerfileProblems(`FROM --platform=linux/amd64 node:26${D}\n`).length, 0],
  ];
  let bad = 0;
  for (const [name, got, want] of cases) {
    if (got !== want) {
      console.error(`self-test: ${name}: ${got} problem(s), expected ${want}`);
      bad++;
    }
  }
  if (bad) process.exit(1);
  console.log(`self-test: ${cases.length} cases`);
}

const args = process.argv.slice(2);
if (args[0] === "--self-test") {
  selfTest();
  args.shift();
}
const files = args.length ? args : ["deploy/compose.yaml", "Dockerfile"];
const problems = files.flatMap(check);
if (problems.length) {
  for (const p of problems) console.error(p);
  console.error(`image pins: ${problems.length} problem(s)`);
  process.exit(1);
}
console.log(`image pins: ${files.join(", ")} — every image pinned by digest`);
