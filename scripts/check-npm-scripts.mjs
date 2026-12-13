#!/usr/bin/env node
/**
 * Every npm script must be able to start.
 *
 * Measured on main at fbd7d41: `replay`, `revive` and `bootstrap:credential`
 * (and `geography:seed` before #122) called `vite-node`, which is not a
 * dependency of this repository, so each failed with `vite-node: not found` on
 * a clean install. Nothing in CI ran them, so nothing noticed. This check runs
 * in two passes:
 *
 *   1. static: every command a script runs must resolve — to an executable in
 *      node_modules/.bin, to a binary on PATH, or to `npm`. A `node <file>`
 *      must name a file that exists, or a dist/*.js whose src/*.ts exists and
 *      is built by the same script (`tsc -p tsconfig.build.json && …`).
 *   2. live: every operator command is run with `--help` and no DATABASE_URL
 *      or token, and must exit 0 and print its usage. That is the run that
 *      would have failed with `vite-node: not found`.
 *
 *   node scripts/check-npm-scripts.mjs              # both passes
 *   node scripts/check-npm-scripts.mjs --static     # pass 1 only
 *   node scripts/check-npm-scripts.mjs --self-test  # the check refuses what it must
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** Operator commands run live with --help. A new CLI script must be added here. */
export const HELP_SCRIPTS = ["replay", "revive", "bootstrap:credential", "geography:seed"];

/**
 * Servers, migrations and the suite are not run live (they need a database or
 * run for minutes); pass 1 still resolves every command they call.
 * `tsc -p tsconfig.build.json` is what produces dist/.
 */
const BUILD_BINS = new Set(["tsc"]);

/**
 * Scripts that run dist/ built earlier by `npm run build`, on purpose: the
 * image builds once (Dockerfile `RUN npm run build`) and starts many times, and
 * rebuilding on every start would put a compiler in the runtime path. Allowed
 * only while a `build` script produces dist/ with tsconfig.build.json.
 */
const PREBUILT = new Set(["start", "start:relay"]);

function onPath(bin, env) {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

/** Split `a && b ; c || d` into commands, dropping leading VAR=value words. */
export function commandsOf(script) {
  return script
    .split(/&&|\|\||;|\|/)
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .map((words) => {
      let i = 0;
      while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
      return words.slice(i);
    })
    .filter((words) => words.length > 0);
}

/**
 * Pass 1. `resolveBin(bin)` answers whether a binary exists; injectable so the
 * self-test can prove a missing one is reported without touching PATH.
 */
export function staticProblems(scripts, { resolveBin, fileExists }) {
  const problems = [];
  for (const [name, script] of Object.entries(scripts)) {
    const commands = commandsOf(script);
    const builds = commands.some((words) => BUILD_BINS.has(words[0]) && words.includes("tsconfig.build.json"));
    for (const words of commands) {
      const bin = words[0];
      if (bin === "npm") {
        if (words[1] === "run" && words[2] !== undefined && !(words[2] in scripts)) {
          problems.push(`${name}: runs unknown script "${words[2]}"`);
        }
        continue;
      }
      if (!resolveBin(bin)) {
        problems.push(`${name}: "${bin}" is not in node_modules/.bin or on PATH (${script})`);
        continue;
      }
      if (bin === "node" || bin === "bash" || bin === "sh") {
        const file = words.find((word, index) => index > 0 && !word.startsWith("-"));
        if (file === undefined) continue;
        if (fileExists(file)) continue;
        const dist = /^dist\/(.+)\.js$/.exec(file);
        if (dist !== null && fileExists(`src/${dist[1]}.ts`)) {
          const prebuilt = PREBUILT.has(name) && /tsconfig\.build\.json/.test(scripts.build ?? "");
          if (!builds && !prebuilt) problems.push(`${name}: runs ${file} but does not build it first (${script})`);
          continue;
        }
        problems.push(`${name}: ${file} does not exist (${script})`);
      }
    }
  }
  return problems;
}

function realResolver(env) {
  return (bin) => existsSync(join(root, "node_modules", ".bin", bin)) || onPath(bin, env);
}

function realFileExists(file) {
  return existsSync(join(root, file));
}

/** Pass 2: each operator command, with nothing it could act on. */
function liveProblems(scripts) {
  const problems = [];
  const env = { ...process.env };
  for (const key of ["DATABASE_URL", "REPLAY_TOKEN", "REVIVE_TOKEN"]) delete env[key];
  for (const name of HELP_SCRIPTS) {
    if (!(name in scripts)) {
      problems.push(`${name}: listed as an operator command but missing from package.json`);
      continue;
    }
    const run = spawnSync("npm", ["run", "--silent", name, "--", "--help"], {
      cwd: root,
      env,
      encoding: "utf8",
      timeout: 180_000,
    });
    const out = `${run.stdout ?? ""}`;
    if (run.status !== 0 || !/Usage:/.test(out)) {
      problems.push(
        `${name}: \`npm run ${name} -- --help\` exited ${run.status ?? run.signal} ` +
          `without usage\n    stdout: ${out.trim().slice(0, 400)}\n    stderr: ${(run.stderr ?? "").trim().slice(0, 400)}`,
      );
    } else {
      process.stdout.write(`ok  npm run ${name} -- --help\n`);
    }
  }
  return problems;
}

function selfTest() {
  const resolveBin = (bin) => ["node", "tsc", "vitest", "bash"].includes(bin);
  const fileExists = (file) => ["scripts/a.mjs", "src/x/main.ts"].includes(file);
  const cases = [
    { name: "missing binary (the vite-node defect)", scripts: { replay: "vite-node src/x/main.ts --" }, expect: 1 },
    { name: "env prefix does not hide a missing binary", scripts: { t: "FOO=1 vite-node x" }, expect: 1 },
    { name: "missing binary after &&", scripts: { t: "tsc -p tsconfig.build.json && ts-node x" }, expect: 1 },
    { name: "node on a missing file", scripts: { t: "node scripts/gone.mjs" }, expect: 1 },
    { name: "dist without a build step", scripts: { t: "node dist/x/main.js" }, expect: 1 },
    { name: "start without a build script", scripts: { start: "node dist/x/main.js" }, expect: 1 },
    { name: "start with a build script is fine", scripts: { build: "tsc -p tsconfig.build.json", start: "node dist/x/main.js" }, expect: 0 },
    { name: "unknown npm run target", scripts: { t: "npm run nope" }, expect: 1 },
    { name: "built dist entry is fine", scripts: { t: "tsc -p tsconfig.build.json && node dist/x/main.js" }, expect: 0 },
    { name: "plain node script is fine", scripts: { t: "node scripts/a.mjs up", u: "WASLA_TEST_PASS=suite vitest run" }, expect: 0 },
    { name: "npm run of a known script is fine", scripts: { a: "node scripts/a.mjs", b: "npm run a && npm run a" }, expect: 0 },
  ];
  let failed = 0;
  for (const c of cases) {
    const got = staticProblems(c.scripts, { resolveBin, fileExists }).length;
    const ok = c.expect === 0 ? got === 0 : got >= c.expect;
    process.stdout.write(`${ok ? "ok  " : "FAIL"} ${c.name} (${got} problem(s))\n`);
    if (!ok) failed += 1;
  }
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  for (const name of HELP_SCRIPTS) {
    if (!(name in scripts)) {
      process.stdout.write(`FAIL operator command ${name} missing from package.json\n`);
      failed += 1;
    }
  }
  return failed === 0 ? 0 : 1;
}

function main(argv) {
  if (argv.includes("--self-test")) return selfTest();
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const problems = staticProblems(scripts, { resolveBin: realResolver(process.env), fileExists: realFileExists });
  if (problems.length === 0) process.stdout.write(`ok  ${Object.keys(scripts).length} npm scripts resolve\n`);
  if (!argv.includes("--static")) problems.push(...liveProblems(scripts));
  if (problems.length > 0) {
    process.stderr.write(`npm script check failed:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
