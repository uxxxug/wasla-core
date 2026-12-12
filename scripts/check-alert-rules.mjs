#!/usr/bin/env node
/**
 * Alert rules may only name metrics that exist (docs/backup-dr.md §8).
 *
 * An alert on a metric nobody exports never fires: it is a silent false
 * "all clear". This check reads every `expr` in deploy/observability/alerts.yml
 * and refuses any metric name that is neither in CORE's closed catalogue
 * (src/platform/observability/metrics.ts, including histogram suffixes) nor in
 * the backup textfile set written by deploy/backup/*.sh, nor `up`.
 * It also refuses an alert without `severity` and a backup textfile metric
 * that no script writes. Self-test: `--self-test` proves the check fails on an
 * unknown name.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), "utf8");

function catalogue() {
  const src = read("src/platform/observability/metrics.ts");
  const block = src.slice(src.indexOf("export const CATALOGUE"), src.indexOf("} as const;"));
  const names = new Map();
  for (const m of block.matchAll(/^ {2}(core_[a-z_]+): \{\s*\n\s*type: "(counter|gauge|histogram)"/gm)) names.set(m[1], m[2]);
  if (names.size === 0) throw new Error("could not read the metric catalogue");
  return names;
}

function backupMetrics() {
  const names = new Set();
  for (const f of readdirSync(join(root, "deploy/backup")).filter((f) => f.endsWith(".sh"))) {
    for (const m of read(`deploy/backup/${f}`).matchAll(/textfile_metric "[^"]+" (wasla_[a-z_]+)/g)) names.add(m[1]);
  }
  return names;
}

const FUNCTIONS = new Set([
  "sum", "rate", "increase", "max", "min", "avg", "by", "without", "on", "ignoring", "time", "absent",
  "histogram_quantile", "clamp_min", "clamp_max", "le", "and", "or", "unless", "bool", "count", "offset",
]);

export function check(rulesText, known, written) {
  const errors = [];
  const alerts = [...rulesText.matchAll(/- alert: ([A-Za-z0-9]+)\n([\s\S]*?)(?=\n {6}- alert:|\n {2}- name:|$)/g)];
  if (alerts.length === 0) errors.push("no alerts found");
  for (const [, name, body] of alerts) {
    const expr = (body.match(/expr: (\|\n(?: {10}.*\n?)+|.*)/) ?? [])[1] ?? "";
    if (!expr) errors.push(`${name}: no expr`);
    if (!/severity: (critical|warning|info)/.test(body)) errors.push(`${name}: severity must be critical|warning|info`);
    const cleaned = expr.replace(/"[^"]*"/g, '""').replace(/\{[^}]*\}/g, "{}").replace(/\[[^\]]*\]/g, "[]")
      .replace(/\b(by|without|on|ignoring)\s*\([^)]*\)/g, "")
      .replace(/\b\d+(\.\d+)?(e[-+]?\d+)?\b/gi, "0");
    for (const [token] of cleaned.matchAll(/[a-zA-Z_][a-zA-Z0-9_]*/g)) {
      if (FUNCTIONS.has(token) || /^\d/.test(token)) continue;
      const base = token.replace(/_(bucket|sum|count)$/, "");
      const ok =
        token === "up" ||
        written.has(token) ||
        (known.has(token) && !(known.get(token) === "histogram")) ||
        (known.get(base) === "histogram" && base !== token);
      if (!ok) errors.push(`${name}: unknown metric '${token}' (not in CORE's catalogue nor written by deploy/backup)`);
    }
  }
  return errors;
}

const rules = read("deploy/observability/alerts.yml");
const known = catalogue();
const written = backupMetrics();

if (process.argv.includes("--self-test")) {
  const bad = check("  - name: g\n    rules:\n      - alert: X\n        expr: core_does_not_exist > 0\n        labels: { severity: warning }\n", known, written);
  const hist = check("  - name: g\n    rules:\n      - alert: Y\n        expr: core_http_request_duration_seconds > 0\n        labels: { severity: warning }\n", known, written);
  const good = check("  - name: g\n    rules:\n      - alert: Z\n        expr: core_queue_depth > 0\n        labels: { severity: warning }\n", known, written);
  if (bad.length !== 1 || hist.length !== 1 || good.length !== 0) {
    console.error("self-test failed", { bad, hist, good });
    process.exit(1);
  }
  console.log("check-alert-rules self-test: unknown name and bare histogram refused, known gauge accepted");
}

const errors = check(rules, known, written);
for (const n of ["wasla_backup_last_success_timestamp_seconds", "wasla_backup_replica_last_success_timestamp_seconds", "wasla_restore_drill_last_success_timestamp_seconds"]) {
  if (!written.has(n)) errors.push(`backup metric ${n} is alerted on but no deploy/backup script writes it`);
}
if (errors.length) {
  console.error(`alert rules: ${errors.length} problem(s)\n${errors.map((e) => `  ✗ ${e}`).join("\n")}`);
  process.exit(1);
}
console.log(`alert rules: ${[...rules.matchAll(/- alert: /g)].length} alerts, every metric exists (${known.size} catalogue + ${written.size} backup)`);
