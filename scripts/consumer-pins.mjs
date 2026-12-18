#!/usr/bin/env node
/**
 * Consumer pins (audit F-07, step 2/2).
 *
 * CORE CI checks out Market, Move Pro, Trust and Tools to test itself against
 * them. Until this file every one of those checkouts took the consumer's
 * default branch, so a merge in another repository could turn CORE main red
 * with no CORE commit at all — which is what happened on 2026-12-17 (tools#34
 * and move-pro#81 merged; CORE main failed the registry and the stack jobs).
 *
 * Now every consumer checkout names a full 40-character commit, on a line that
 * ends in `# consumer-pin: <repo>`:
 *
 *   .github/workflows/ci.yml                 `ref: <sha>` under `repository: waslah-app/<repo>`
 *   .github/workflows/contract-registry.yml  `PIN_<repo>=<sha>` in the fetch step
 *
 * Moving a pin is a CORE pull request like any other, reviewed on its own
 * head: the consumer's change reaches CORE CI only when somebody chooses to
 * take it, and the PR that takes it is where any breakage shows.
 *
 *   node scripts/consumer-pins.mjs --check      every consumer checkout pinned, one SHA per repo (CI)
 *   node scripts/consumer-pins.mjs --drift [--annotate]
 *                                               pinned vs. each default branch now (report, exit 0);
 *                                               --annotate adds a GitHub `::warning::` per pin that is behind
 *   node scripts/consumer-pins.mjs --update [repo ...]
 *                                               rewrite the pins to each default branch's head now
 *   node scripts/consumer-pins.mjs --set repo=<sha> [...]
 *                                               rewrite one repo's pins to a given full SHA
 *   node scripts/consumer-pins.mjs --checkout-heads <dir>
 *                                               each consumer's default-branch head, by SHA, into
 *                                               <dir>/wasla-<repo>: for the nightly informational
 *                                               registry run only. No gating step may use it, and the
 *                                               workflows must not clone by branch (problemsIn)
 *   node scripts/consumer-pins.mjs --self-test  the checker rejects the shapes it exists to reject
 *
 * When to move a pin: docs/governance/CONSUMER_PINS.md.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const ORG = "waslah-app";
export const CONSUMERS = ["market", "move-pro", "trust", "tools"];
export const FILES = [".github/workflows/ci.yml", ".github/workflows/contract-registry.yml"];

const SHA = /^[0-9a-f]{40}$/;
const PIN_LINE = /^(\s*)(ref: |PIN_([a-z_]+)=)(\S+)(\s+# consumer-pin: ([a-z-]+))\s*$/;
const REPOSITORY_LINE = new RegExp(`^\\s*repository:\\s*${ORG}/([a-z-]+)\\s*$`);

/** Every pin line in `text`: where it is, which repo it names, and the value. */
export function pinsIn(file, text) {
  const pins = [];
  text.split("\n").forEach((line, index) => {
    const m = PIN_LINE.exec(line);
    if (m) pins.push({ file, line: index + 1, repo: m[6], value: m[4], variable: m[3] ?? null });
  });
  return pins;
}

/**
 * Problems in one workflow's text. A consumer checkout is a
 * `repository: waslah-app/<repo>` line; it must be followed, inside the same
 * `with:` block, by a pinned `ref:` naming the same repo.
 */
export function problemsIn(file, text) {
  const problems = [];
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    const m = REPOSITORY_LINE.exec(line);
    if (!m) return;
    const repo = m[1];
    if (repo === "core") return;
    const indent = line.length - line.trimStart().length;
    let pinned = false;
    let reported = false;
    for (let j = index + 1; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() === "") continue;
      if (next.length - next.trimStart().length < indent) break;
      if (/^\s*ref:/.test(next)) {
        const pin = PIN_LINE.exec(next);
        reported = true;
        if (!pin) problems.push(`${file}:${j + 1}: ref for ${repo} lacks "# consumer-pin: ${repo}"`);
        else if (pin[6] !== repo) problems.push(`${file}:${j + 1}: ref under ${repo} is marked consumer-pin: ${pin[6]}`);
        else if (!SHA.test(pin[4])) problems.push(`${file}:${j + 1}: ${repo} is pinned to "${pin[4]}", not a full 40-character SHA`);
        else {
          pinned = true;
          reported = false;
        }
        break;
      }
    }
    if (!pinned && !reported) {
      problems.push(`${file}:${index + 1}: checkout of ${ORG}/${repo} has no pinned ref (it would take the default branch)`);
    }
  });
  for (const pin of pinsIn(file, text)) {
    if (!SHA.test(pin.value)) problems.push(`${file}:${pin.line}: ${pin.repo} is pinned to "${pin.value}", not a full 40-character SHA`);
    if (!CONSUMERS.includes(pin.repo)) problems.push(`${file}:${pin.line}: "${pin.repo}" is not a consumer (${CONSUMERS.join(", ")})`);
    if (pin.variable !== null && pin.variable !== pin.repo.replace(/-/g, "_")) {
      problems.push(`${file}:${pin.line}: PIN_${pin.variable} is marked consumer-pin: ${pin.repo}`);
    }
  }
  if (/git clone[^\n]*github\.com\/waslah-app\//.test(text)) {
    problems.push(`${file}: clones a consumer by branch ("git clone"); fetch the pinned SHA instead`);
  }
  return problems;
}

/** Problems across the files: each file's own, then one SHA per repo everywhere. */
export function check(texts) {
  const problems = [];
  const all = [];
  for (const [file, text] of Object.entries(texts)) {
    problems.push(...problemsIn(file, text));
    all.push(...pinsIn(file, text));
  }
  for (const repo of CONSUMERS) {
    const values = [...new Set(all.filter((p) => p.repo === repo).map((p) => p.value))];
    if (values.length > 1) problems.push(`${repo} is pinned to ${values.length} different commits: ${values.join(", ")}`);
  }
  const registry = texts[".github/workflows/contract-registry.yml"];
  if (registry !== undefined) {
    const named = new Set(pinsIn(".github/workflows/contract-registry.yml", registry).map((p) => p.repo));
    for (const repo of CONSUMERS) {
      if (!named.has(repo)) problems.push(`.github/workflows/contract-registry.yml: no PIN_${repo.replace(/-/g, "_")} for ${repo}`);
    }
  }
  return { problems, pins: all };
}

/** `text` with every pin of `repo` set to `sha`. */
export function rewrite(text, repo, sha) {
  if (!SHA.test(sha)) throw new Error(`${repo}: "${sha}" is not a full 40-character SHA`);
  return text
    .split("\n")
    .map((line) => {
      const m = PIN_LINE.exec(line);
      return m && m[6] === repo ? `${m[1]}${m[2]}${sha}${m[5]}` : line;
    })
    .join("\n");
}

function readAll() {
  return Object.fromEntries(FILES.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]));
}

function defaultHead(repo) {
  const out = execFileSync("git", ["ls-remote", `https://github.com/${ORG}/${repo}.git`, "HEAD"], { encoding: "utf8" });
  const sha = out.split(/\s+/)[0] ?? "";
  if (!SHA.test(sha)) throw new Error(`${repo}: could not read the default branch head (got "${out.trim()}")`);
  return sha;
}

function currentPins(texts) {
  const { pins } = check(texts);
  return Object.fromEntries(CONSUMERS.map((repo) => [repo, pins.find((p) => p.repo === repo)?.value ?? null]));
}

function selfTest() {
  const good = [
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "        with:",
    "          repository: waslah-app/market",
    `          ref: ${"a".repeat(40)} # consumer-pin: market`,
    "          path: .wasla-market",
  ].join("\n");
  const cases = [
    ["a pinned checkout passes", good, 0],
    ["no ref (default branch)", good.replace(/\n.*consumer-pin.*/, ""), 1],
    ["a branch name", good.replace("a".repeat(40), "main"), 1],
    ["a short SHA", good.replace("a".repeat(40), "a".repeat(12)), 1],
    ["a ref without the marker", good.replace(" # consumer-pin: market", ""), 1],
    ["a marker naming another repo", good.replace("consumer-pin: market", "consumer-pin: tools"), 1],
    ["a git clone by branch", `${good}\n        run: git clone https://github.com/waslah-app/trust.git x`, 1],
  ];
  let failed = 0;
  for (const [label, text, expected] of cases) {
    const got = problemsIn("self-test.yml", text).length > 0 ? 1 : 0;
    const ok = got === expected;
    if (!ok) failed += 1;
    console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
  }
  const two = check({
    "a.yml": good,
    "b.yml": good.replace("a".repeat(40), "b".repeat(40)),
  }).problems.some((p) => p.includes("different commits"));
  console.log(`${two ? "ok  " : "FAIL"} one repo pinned to two commits is refused`);
  if (!two) failed += 1;
  const moved = rewrite(good, "market", "c".repeat(40));
  const movedOk = moved.includes(`ref: ${"c".repeat(40)} # consumer-pin: market`) && problemsIn("x", moved).length === 0;
  console.log(`${movedOk ? "ok  " : "FAIL"} --set rewrites the pin and keeps the marker`);
  if (!movedOk) failed += 1;
  if (failed > 0) {
    console.error(`consumer-pins self-test: ${failed} case(s) failed`);
    process.exit(1);
  }
  console.log("consumer-pins self-test passed");
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === "--self-test") return selfTest();
  const texts = readAll();
  if (command === "--check" || command === undefined) {
    const { problems } = check(texts);
    if (problems.length > 0) {
      for (const p of problems) console.error(`✗ ${p}`);
      console.error(`consumer pins: ${problems.length} problem(s) — docs/governance/CONSUMER_PINS.md`);
      process.exit(1);
    }
    const pins = currentPins(texts);
    console.log(`consumer pins: ${CONSUMERS.map((r) => `${r}@${pins[r]?.slice(0, 12)}`).join(", ")}`);
    return;
  }
  if (command === "--drift") {
    const pins = currentPins(texts);
    for (const repo of CONSUMERS) {
      const head = defaultHead(repo);
      const state = head === pins[repo] ? "current" : "behind";
      const compare = state === "behind" ? `  https://github.com/${ORG}/${repo}/compare/${pins[repo]}...${head}` : "";
      console.log(`${repo.padEnd(9)} pinned ${pins[repo]}  head ${head}  ${state}${compare}`);
      if (state === "behind" && rest.includes("--annotate")) {
        console.log(
          `::warning title=consumer pin behind::${repo} is pinned at ${pins[repo]?.slice(0, 12)}, its default branch is ${head.slice(0, 12)}. Move it in a CORE PR: node scripts/consumer-pins.mjs --update ${repo} (docs/governance/CONSUMER_PINS.md)`,
        );
      }
    }
    return;
  }
  if (command === "--checkout-heads") {
    const [dir] = rest;
    if (!dir) throw new Error("--checkout-heads needs a directory");
    for (const repo of CONSUMERS) {
      const head = defaultHead(repo);
      const target = join(dir, `wasla-${repo}`);
      const git = (...args) => execFileSync("git", args, { stdio: ["ignore", "ignore", "inherit"] });
      git("init", "--quiet", target);
      git("-C", target, "fetch", "--quiet", "--depth", "1", "--no-tags", `https://github.com/${ORG}/${repo}.git`, head);
      git("-C", target, "checkout", "--quiet", "--detach", "FETCH_HEAD");
      const got = execFileSync("git", ["-C", target, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (got !== head) throw new Error(`wasla-${repo}: fetched ${got}, default head ${head}`);
      console.log(`wasla-${repo} ${got} (default branch head, not the pin)`);
    }
    return;
  }
  if (command === "--update" || command === "--set") {
    const targets = {};
    if (command === "--update") {
      for (const repo of rest.length > 0 ? rest : CONSUMERS) {
        if (!CONSUMERS.includes(repo)) throw new Error(`unknown consumer "${repo}"`);
        targets[repo] = defaultHead(repo);
      }
    } else {
      for (const arg of rest) {
        const [repo, sha] = arg.split("=");
        if (!CONSUMERS.includes(repo ?? "")) throw new Error(`unknown consumer "${repo}"`);
        targets[repo] = sha ?? "";
      }
    }
    const before = currentPins(texts);
    for (const file of FILES) {
      let text = texts[file];
      for (const [repo, sha] of Object.entries(targets)) text = rewrite(text, repo, sha);
      if (text !== texts[file]) writeFileSync(join(ROOT, file), text);
      texts[file] = text;
    }
    for (const [repo, sha] of Object.entries(targets)) {
      console.log(`${repo.padEnd(9)} ${before[repo]} -> ${sha}${before[repo] === sha ? "  (unchanged)" : ""}`);
    }
    const { problems } = check(texts);
    if (problems.length > 0) {
      for (const p of problems) console.error(`✗ ${p}`);
      process.exit(1);
    }
    return;
  }
  console.error(`unknown command "${command}"; use --check, --drift, --update [repo ...], --set repo=<sha>, --checkout-heads <dir> or --self-test`);
  process.exit(2);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
