/**
 * Contract content and compatibility, for the registry gate
 * (docs/governance/CONTRACT_REGISTRY.md R-3, R-6; scripts/check-contract-registry.mjs).
 *
 * Two questions are answered here, and both are about *meaning*, not bytes:
 *
 *  1. "Did this contract change between two Core revisions?" — used by X4 (is a
 *     consumer's Core pin stale for a contract it uses?). An edited description
 *     or example is not a change a consumer can observe, so annotations are
 *     stripped before comparing. HTTP operations are compared one operation at a
 *     time, with every `$ref` resolved, so editing `POST /v1/wallets` no longer
 *     makes every HTTP consumer's pin stale — but editing a component schema an
 *     operation references does.
 *
 *  2. "Is the change breaking?" — used by C1 (a consumed contract may only change
 *     additively within its version). The rule is the published one: additive
 *     optional fields only. Concretely, the ONLY non-annotation differences that
 *     are not breaking are:
 *       - a new key under `properties` that is not also newly `required`;
 *       - a new response status under an operation's `responses`;
 *       - a new parameter that is not `required: true`.
 *     Everything else — a removed property, a new or dropped `required` entry, an
 *     enum value added or removed, a type change, a new or removed constraint
 *     keyword, a removed operation or response — is breaking and needs a `.vN`
 *     (events) or `/v2` (HTTP). Deliberately conservative: a false "breaking" is
 *     answered by publishing a new version; a false "additive" breaks a consumer
 *     in production.
 *
 * Pure functions plus two readers. No dependency: the OpenAPI subset parser is
 * the one the HTTP declaration tests already trust (tests/support/openapi.ts,
 * loaded through Node's built-in type stripping).
 */
import { execFileSync } from "node:child_process";

const ANNOTATIONS = new Set(["description", "title", "summary", "examples", "example", "$comment"]);

export function stripAnnotations(value) {
  if (Array.isArray(value)) return value.map(stripAnnotations);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (ANNOTATIONS.has(key)) continue;
      out[key] = stripAnnotations(value[key]);
    }
    return out;
  }
  return value;
}

export function canonical(value) {
  return JSON.stringify(stripAnnotations(value));
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Differences between two annotation-stripped contract values.
 * Returns `{ breaking: string[], additive: string[] }` with JSON-pointer-ish paths.
 */
export function classify(before, after) {
  const out = { breaking: [], additive: [] };
  walk(stripAnnotations(before), stripAnnotations(after), "", out);
  return out;
}

function walk(a, b, path, out) {
  if (same(a, b)) return;
  if (!isObj(a) || !isObj(b)) {
    out.breaking.push(`${path || "/"} changed`);
    return;
  }
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    const here = `${path}/${key}`;
    if (key === "properties" && isObj(a[key]) && isObj(b[key])) {
      const newlyRequired = new Set((b.required ?? []).filter((r) => !(a.required ?? []).includes(r)));
      for (const p of Object.keys(a[key])) if (!(p in b[key])) out.breaking.push(`${here}/${p} removed`);
      for (const p of Object.keys(b[key])) {
        if (p in a[key]) walk(a[key][p], b[key][p], `${here}/${p}`, out);
        else if (newlyRequired.has(p)) out.breaking.push(`${here}/${p} added as required`);
        else out.additive.push(`${here}/${p} added (optional)`);
      }
      continue;
    }
    if (key === "required" && Array.isArray(a[key] ?? []) && Array.isArray(b[key] ?? [])) {
      const before = new Set(a[key] ?? []);
      const after = new Set(b[key] ?? []);
      for (const r of after) if (!before.has(r)) out.breaking.push(`${here}: "${r}" became required`);
      for (const r of before) if (!after.has(r)) out.breaking.push(`${here}: "${r}" is no longer required`);
      continue;
    }
    if (key === "responses" && isObj(a[key]) && isObj(b[key])) {
      for (const s of Object.keys(a[key])) if (!(s in b[key])) out.breaking.push(`${here}/${s} removed`);
      for (const s of Object.keys(b[key])) {
        if (s in a[key]) walk(a[key][s], b[key][s], `${here}/${s}`, out);
        else out.additive.push(`${here}/${s} added`);
      }
      continue;
    }
    if (key === "parameters" && Array.isArray(a[key]) && Array.isArray(b[key])) {
      const id = (p) => (isObj(p) ? `${p.in}:${p.name}` : JSON.stringify(p));
      const before = new Map(a[key].map((p) => [id(p), p]));
      const after = new Map(b[key].map((p) => [id(p), p]));
      for (const [k] of before) if (!after.has(k)) out.breaking.push(`${here}[${k}] removed`);
      for (const [k, p] of after) {
        if (before.has(k)) walk(before.get(k), p, `${here}[${k}]`, out);
        else if (isObj(p) && p.required === true) out.breaking.push(`${here}[${k}] added as required`);
        else out.additive.push(`${here}[${k}] added (optional)`);
      }
      continue;
    }
    if (!(key in a)) out.breaking.push(`${here} added`);
    else if (!(key in b)) out.breaking.push(`${here} removed`);
    else walk(a[key], b[key], here, out);
  }
}

// ------------------------------------------------------------- reading

let yamlModule = null;
async function yaml() {
  if (!yamlModule) yamlModule = await import(new URL("../../tests/support/openapi.ts", import.meta.url).href);
  return yamlModule;
}

/** Every operation of an OpenAPI document, `$ref`s resolved (cycles left as `$ref`). */
export async function operationsOf(source) {
  const { parseYaml } = await yaml();
  const doc = parseYaml(source);
  const lookup = (ref) => {
    if (!ref.startsWith("#/")) return undefined;
    let node = doc;
    for (const part of ref.slice(2).split("/")) {
      if (!isObj(node) || !(part in node)) return undefined;
      node = node[part];
    }
    return node;
  };
  const resolveDeep = (node, stack) => {
    if (Array.isArray(node)) return node.map((n) => resolveDeep(n, stack));
    if (!isObj(node)) return node;
    if (typeof node.$ref === "string") {
      if (stack.includes(node.$ref)) return { $ref: node.$ref };
      const target = lookup(node.$ref);
      if (target === undefined) return { $ref: node.$ref, unresolved: true };
      return resolveDeep(target, [...stack, node.$ref]);
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = resolveDeep(v, stack);
    return out;
  };
  const ops = new Map();
  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    for (const method of ["get", "post", "put", "patch", "delete"]) {
      if (isObj(item) && item[method]) ops.set(`${method.toUpperCase()} ${path}`, resolveDeep(item[method], []));
    }
  }
  return ops;
}

/** `git show <rev>:<path>`, or null when the path does not exist at that revision. */
export function gitShow(root, rev, path) {
  try {
    return execFileSync("git", ["-C", root, "show", `${rev}:${path}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

/**
 * A contract's content at a revision, as a reader of `(path) => text|null`.
 * Returns `undefined` when the contract does not exist there.
 */
export async function contractContent(entry, read, cache = new Map()) {
  if (entry.kind === "http") {
    const key = "openapi";
    if (!cache.has(key)) {
      const text = read(entry.file);
      cache.set(key, text === null ? null : await operationsOf(text));
    }
    const ops = cache.get(key);
    return ops ? ops.get(entry.id) : undefined;
  }
  const text = read(entry.file);
  if (text === null) return undefined;
  return JSON.parse(text);
}
