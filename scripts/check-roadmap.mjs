#!/usr/bin/env node
/**
 * Roadmap freshness gate.
 *
 * Rule (mandatory across all three WASLA repositories): a push that changes
 * implementation must update ROADMAP.md in the same cycle. This script compares
 * the pushed range and fails when code moved but the roadmap did not.
 *
 * Usage: node scripts/check-roadmap.mjs [baseRef] [headRef]
 * In CI the refs come from the push event (each push must carry its own
 * ROADMAP.md change) or, for a pull request, from the PR base; locally it
 * defaults to HEAD~1..HEAD. A new branch (before = 000…) is compared with its
 * merge-base on origin/main, and so is a forced push (PUSH_FORCED=true) whose
 * `before` is not an ancestor of the new head. In CI an unresolvable range
 * fails instead of skipping.
 */
import { execSync } from "node:child_process";

const ZERO = /^0+$/;
const head = process.argv[3] || process.env.HEAD_SHA || "HEAD";
let base = process.argv[2] || process.env.BASE_SHA || "HEAD~1";
const inCi = Boolean(process.env.CI);

function git(args) {
  try {
    return execSync(`git ${args}`, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

// A push that creates a branch reports `before` = 0000…: there is no previous
// head. Compare against where the branch left the default branch instead of
// skipping — skipping let a branch's first push through unchecked.
if (ZERO.test(base)) {
  const def = process.env.DEFAULT_BRANCH || "main";
  const mergeBase = git(`merge-base origin/${def} ${head}`);
  if (!mergeBase) {
    console.error(`Roadmap check: new branch, and no merge-base with origin/${def} (fetch-depth 0 required).`);
    process.exit(1);
  }
  base = mergeBase;
  console.log(`Roadmap check: new branch, comparing against its merge-base with origin/${def} (${mergeBase.slice(0, 7)}).`);
}

// A force-push (every rebase) reports `before` = the old head, which is no
// longer an ancestor and usually was never fetched (run 49041539690:
// "cannot resolve ca23fe7..49db462"). GitHub marks such pushes `forced`; compare
// the whole branch against its merge-base instead — a superset of the pushed
// range, so the branch as a whole must carry a ROADMAP.md change. An
// unresolvable `before` on a push that is NOT forced still fails closed below.
const forced = process.env.PUSH_FORCED === "true";
if (forced && !ZERO.test(base) && git(`merge-base --is-ancestor ${base} ${head}`) === null) {
  const def = process.env.DEFAULT_BRANCH || "main";
  const mergeBase = git(`merge-base origin/${def} ${head}`);
  if (!mergeBase) {
    console.error(`Roadmap check: forced push, and no merge-base with origin/${def} (fetch-depth 0 required).`);
    process.exit(1);
  }
  console.log(
    `Roadmap check: forced push (${base.slice(0, 7)} is not an ancestor of ${head.slice(0, 7)}), comparing the branch against its merge-base with origin/${def} (${mergeBase.slice(0, 7)}).`,
  );
  base = mergeBase;
}

function changedFiles(from, to) {
  const out = git(`diff --name-only ${from} ${to}`);
  return out === null ? null : out.split("\n").map((l) => l.trim()).filter(Boolean);
}

const files = changedFiles(base, head);
if (files === null) {
  // Locally (first commit, shallow clone) this is informational; in CI the
  // checkout is full-depth, so an unresolvable range is a broken gate, not a pass.
  if (inCi) {
    console.error(`Roadmap check FAILED: cannot resolve the commit range ${base}..${head} in CI.`);
    process.exit(1);
  }
  console.log("Roadmap check skipped: cannot resolve the commit range (first commit or shallow clone).");
  process.exit(0);
}

const IMPLEMENTATION = /^(src\/|db\/|contracts\/|scripts\/|package\.json$|\.github\/workflows\/)/;
const implementationChanged = files.some((f) => IMPLEMENTATION.test(f));
const roadmapChanged = files.includes("ROADMAP.md");

if (implementationChanged && !roadmapChanged) {
  console.error("ROADMAP.md was not updated alongside implementation changes:");
  for (const f of files.filter((f) => IMPLEMENTATION.test(f))) console.error(`  - ${f}`);
  console.error("\nUpdate ROADMAP.md in the same commit cycle. This is a hard rule.");
  process.exit(1);
}

console.log(
  implementationChanged
    ? "Roadmap check passed: implementation and ROADMAP.md changed together."
    : "Roadmap check passed: no implementation changes in this range.",
);
