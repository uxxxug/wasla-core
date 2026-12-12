#!/usr/bin/env node
/**
 * Exposure gate for the single-host bundle (deploy/compose.yaml).
 *
 * Prometheus, Alertmanager and node-exporter have no authentication of their
 * own; PostgreSQL, the API and the relay must never be reachable except through
 * the TLS edge. So the ONLY service allowed to publish on a non-loopback
 * address is `proxy` (the TLS edge, ports 80/443). Every other published port
 * must name the literal 127.0.0.1 — not a variable that could be set to
 * 0.0.0.0 — and node-exporter/postgres/relay/migrate must publish nothing.
 *
 *   node scripts/check-compose-exposure.mjs [--self-test] [compose.yaml]
 *
 * Standard library only: the file is parsed by indentation (services at two
 * spaces, keys at four, list items at six), which is the shape compose.yaml
 * keeps; an unparseable `ports` entry is an error, never a pass.
 */
import { readFileSync } from "node:fs";

const EDGE = new Set(["proxy"]);
const NO_PORTS = new Set(["postgres", "migrate", "relay", "node-exporter", "backup"]);
const MUST_EXIST = ["proxy", "api", "postgres", "prometheus", "alertmanager", "node-exporter"];

export function publishedPorts(text) {
  const services = new Map();
  let inServices = false;
  let current = null;
  let inPorts = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    if (/^\S/.test(line)) {
      inServices = /^services:\s*$/.test(line);
      current = null;
      inPorts = false;
      continue;
    }
    if (!inServices) continue;
    const svc = line.match(/^ {2}([a-z0-9][a-z0-9-]*):\s*$/);
    if (svc) {
      current = svc[1];
      services.set(current, []);
      inPorts = false;
      continue;
    }
    if (!current) continue;
    const key = line.match(/^ {4}([a-z_]+):/);
    if (key) {
      inPorts = key[1] === "ports";
      continue;
    }
    if (inPorts) {
      const item = line.match(/^ {6}- +["']?([^"']+)["']?\s*$/);
      if (item) services.get(current).push(item[1]);
      else if (line.trim() !== "") throw new Error(`unparseable ports entry in service '${current}': ${raw.trim()}`);
    }
  }
  return services;
}

export function violations(text) {
  const out = [];
  const services = publishedPorts(text);
  for (const name of MUST_EXIST) if (!services.has(name)) out.push(`service '${name}' not found (parser out of date?)`);
  for (const [name, ports] of services) {
    if (EDGE.has(name)) continue;
    if (NO_PORTS.has(name) && ports.length > 0) out.push(`service '${name}' must publish no port, publishes ${ports.join(", ")}`);
    for (const p of ports) {
      if (!/^127\.0\.0\.1:(\d+|\$\{[A-Z0-9_]+(:-\d+)?\}):\d+$/.test(p)) out.push(`service '${name}' publishes '${p}': only the TLS edge may leave the literal 127.0.0.1`);
    }
  }
  return out;
}

function selfTest() {
  const ok = `services:\n  proxy:\n    ports:\n      - "\${X:-0.0.0.0}:443:443"\n  api:\n    ports:\n      - "127.0.0.1:8080:8080"\n  postgres:\n    image: x\n  prometheus:\n    ports:\n      - "127.0.0.1:\${P:-9090}:9090"\n  alertmanager:\n    image: y\n  node-exporter:\n    image: z\n`;
  const cases = [
    ["variable bind", ok.replace('"127.0.0.1:${P:-9090}:9090"', '"${BIND:-127.0.0.1}:9090:9090"')],
    ["wildcard", ok.replace('"127.0.0.1:8080:8080"', '"0.0.0.0:8080:8080"')],
    ["no host part", ok.replace('"127.0.0.1:8080:8080"', '"8080:8080"')],
    ["exporter published", ok.replace("  node-exporter:\n    image: z\n", '  node-exporter:\n    ports:\n      - "127.0.0.1:9100:9100"\n')],
  ];
  if (violations(ok).length !== 0) throw new Error(`self-test: the safe shape was refused: ${violations(ok)}`);
  for (const [label, text] of cases) {
    if (violations(text).length === 0) throw new Error(`self-test: '${label}' was accepted`);
  }
  console.log(`check-compose-exposure self-test: ${cases.length} unsafe shapes refused, the safe shape accepted`);
}

const args = process.argv.slice(2);
if (args.includes("--self-test")) selfTest();
const file = args.find((a) => !a.startsWith("--")) ?? new URL("../deploy/compose.yaml", import.meta.url).pathname;
const found = violations(readFileSync(file, "utf8"));
if (found.length) {
  console.error("compose exposure gate FAILED:");
  for (const v of found) console.error(`  - ${v}`);
  process.exit(1);
}
const services = publishedPorts(readFileSync(file, "utf8"));
console.log(`compose exposure: ${services.size} services; only 'proxy' leaves loopback; ${[...NO_PORTS].filter((s) => services.has(s)).join(", ")} publish nothing`);
