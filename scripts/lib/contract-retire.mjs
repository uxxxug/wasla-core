/**
 * Retired contract surfaces (docs/governance/CONTRACT_REGISTRY.md §5).
 *
 * R-2/R-3 refuse every breaking change to a published contract: within a
 * version only additive optional fields are allowed, and a breaking change
 * ships beside the old one as `.vN` / `/v2`. An owner decision can instead
 * retire a surface outright (owner directive 2026-12-19 §6.2: "remove, no
 * compatibility layer"). This module is the only way such a removal passes,
 * and it is exact:
 *
 *   - `contract`    an event id+version or an HTTP `METHOD /path` that is
 *                   removed as a whole;
 *   - `property`    one property removed from one contract, named by the same
 *                   JSON-pointer-ish path `classify()` reports
 *                   (`<pointer> removed`); the matching
 *                   `<schema>/required: "<name>" is no longer required` is part
 *                   of the same removal;
 *   - `enum-value`  one value removed from one enum (`<pointer> changed`),
 *                   accepted only when the enum after the change is the enum
 *                   before it minus the retired values — nothing added,
 *                   nothing else removed, order kept.
 *
 * Anything a retired entry does not match is still breaking. The caller
 * (scripts/check-contract-registry.mjs) also proves every entry against Core
 * history (`since`: the surface existed there and is gone at HEAD), so the
 * list cannot pre-authorise a future removal, and scans every consumer
 * checkout for references to a retired surface, with no waiver.
 */

export const RETIRE_KINDS = new Set(["contract", "property", "enum-value"]);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Value at a `classify()` path. Segments are joined with "/" and keys may
 * themselves contain "/" (media types such as `application/json`), so the
 * longest key that prefixes the remaining path wins.
 */
export function at(value, pointer) {
  if (pointer === "" || pointer === "/") return value;
  if (value === null || typeof value !== "object") return undefined;
  const rest = pointer.startsWith("/") ? pointer.slice(1) : pointer;
  const keys = Object.keys(value).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (rest === key) return value[key];
    if (rest.startsWith(`${key}/`)) {
      const found = at(value[key], rest.slice(key.length));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** The property name and the schema path of a `.../properties/<name>` pointer. */
function propertyParts(pointer) {
  const i = pointer.lastIndexOf("/properties/");
  if (i === -1) return null;
  return { schema: pointer.slice(0, i), name: pointer.slice(i + "/properties/".length) };
}

/**
 * Which retired entries cover one breaking finding of contract `id`.
 * Returns the indexes into `retired` (empty when the finding is not covered).
 * `before`/`after` are the contract values the finding was computed from.
 */
export function retiredCover(retired, id, finding, before, after) {
  const mine = retired.map((r, i) => [r, i]).filter(([r]) => r.id === id);
  if (finding === "contract removed") {
    return mine.filter(([r]) => r.kind === "contract").map(([, i]) => i);
  }
  for (const [r, i] of mine) {
    if (r.kind !== "property") continue;
    if (finding === `${r.pointer} removed`) return [i];
    const parts = propertyParts(r.pointer);
    if (parts && finding === `${parts.schema}/required: "${parts.name}" is no longer required`) return [i];
  }
  const enumHits = mine.filter(([r]) => r.kind === "enum-value" && finding === `${r.pointer} changed`);
  if (enumHits.length) {
    const was = at(before, enumHits[0][0].pointer);
    const now = at(after, enumHits[0][0].pointer);
    const values = new Set(enumHits.map(([r]) => r.value));
    if (!Array.isArray(was) || !Array.isArray(now)) return [];
    if (![...values].every((v) => was.includes(v))) return [];
    if (!same(now, was.filter((v) => !values.has(v)))) return [];
    return enumHits.map(([, i]) => i);
  }
  return [];
}

/** Breaking findings of `diff` that no retired entry covers. */
export function uncoveredBreaking(retired, id, breaking, before, after, used = new Set()) {
  const out = [];
  for (const b of breaking) {
    const hit = retiredCover(retired, id, b, before, after);
    if (hit.length) for (const i of hit) used.add(i);
    else out.push(b);
  }
  return out;
}

/** Well-formedness of the `retired` list; returns error strings. */
export function retiredShapeErrors(retired, contractIds) {
  const errors = [];
  retired.forEach((r, i) => {
    const where = `R0 retired[${i}] ${r.kind} ${r.id}${r.pointer ? ` ${r.pointer}` : ""}`;
    if (!RETIRE_KINDS.has(r.kind)) errors.push(`${where}: kind must be contract, property or enum-value`);
    if (typeof r.id !== "string" || !r.id) errors.push(`${where}: id (event id+version or METHOD /path) is required`);
    if (typeof r.decision !== "string" || r.decision.trim().length < 10) errors.push(`${where}: decision must name the owner decision`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date ?? "")) errors.push(`${where}: date must be YYYY-MM-DD`);
    if (!/^waslah-app\/[a-z-]+#\d+$/.test(r.pr ?? "")) errors.push(`${where}: pr must be waslah-app/<repo>#<number>`);
    if (!/^[0-9a-f]{40}$/.test(r.since ?? "")) errors.push(`${where}: since must be the full 40-hex Core commit that still had the surface`);
    if (r.kind !== "contract" && !(typeof r.pointer === "string" && r.pointer.startsWith("/"))) errors.push(`${where}: pointer is required`);
    if (r.kind === "property" && !propertyParts(r.pointer ?? "")) errors.push(`${where}: a property pointer ends in /properties/<name>`);
    if (r.kind === "enum-value" && !(typeof r.value === "string" && r.value)) errors.push(`${where}: value is required`);
    if (r.kind === "contract" && contractIds.has(r.id)) {
      errors.push(`${where}: still in contracts[] — a retirement records a removal, it cannot pre-authorise one`);
    }
  });
  const seen = new Set();
  for (const r of retired) {
    const k = JSON.stringify([r.kind, r.id, r.pointer ?? null, r.value ?? null]);
    if (seen.has(k)) errors.push(`R0 retired: duplicate entry ${r.kind} ${r.id} ${r.pointer ?? ""} ${r.value ?? ""}`.trimEnd());
    seen.add(k);
  }
  return errors;
}

/**
 * Proof that entry `r` records a real removal: the surface exists in
 * `atSince` and is gone in `atHead` (contract values; undefined = absent).
 * Returns null when proven, else the reason.
 */
export function retiredProofError(r, atSince, atHead, classify) {
  if (r.kind === "contract") {
    if (atSince === undefined) return `the contract did not exist at ${r.since.slice(0, 12)}`;
    if (atHead !== undefined) return "the contract is still published";
    return null;
  }
  if (atSince === undefined) return `the contract did not exist at ${r.since.slice(0, 12)}`;
  if (atHead === undefined) return "the whole contract is gone — retire it with kind contract instead";
  if (r.kind === "property") {
    return classify(atSince, atHead).breaking.includes(`${r.pointer} removed`) ? null : `${r.pointer} was not removed since ${r.since.slice(0, 12)}`;
  }
  const was = at(atSince, r.pointer);
  const now = at(atHead, r.pointer);
  if (!Array.isArray(was) || !was.includes(r.value)) return `"${r.value}" is not in ${r.pointer} at ${r.since.slice(0, 12)}`;
  if (!Array.isArray(now)) return `${r.pointer} is no longer an enum`;
  if (now.includes(r.value)) return `"${r.value}" is still in ${r.pointer}`;
  return null;
}

/** The token a consumer reference to a narrowed surface must contain. */
export function retiredToken(r) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (r.kind === "property") return new RegExp(`(?<![A-Za-z0-9_])${esc(propertyParts(r.pointer).name)}(?![A-Za-z0-9_])`);
  if (r.kind === "enum-value") return new RegExp(`(["'\`])${esc(r.value)}\\1`);
  return null;
}
