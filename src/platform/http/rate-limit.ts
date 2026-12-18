import { createHash } from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { Clock } from "../clock.js";
import { CoreError } from "../errors.js";
import { putRow } from "../persistence/row-rules.js";
import type { RequestHeaders } from "./headers.js";

/**
 * Ingress rate limiting (milestone 8).
 *
 * Placed at the HTTP edge and nowhere else. A limit inside a domain service
 * would be a business rule with an HTTP status code attached, would fire for
 * work the background workers do on nobody's behalf, and would have to be
 * repeated in every service. The edge is the only place where "a caller is
 * sending too much" is even a meaningful sentence.
 *
 * What it explicitly is not:
 *
 * - It is not applied to the outbox relay, the inbound dispatcher, the delivery
 *   worker or the notification dispatcher. Those never pass through the router:
 *   they are invoked directly by the process that runs them, so they cannot be
 *   throttled by construction rather than by configuration.
 * - It does not participate in the request's transaction. The counter is one
 *   statement of its own, before any handler runs, so a refusal cannot roll back
 *   domain work and domain work cannot roll back a refusal.
 */

/**
 * Route classes. A closed set, because the class is a metric label and a policy
 * key: one class per route would be a limit nobody can reason about and a
 * cardinality problem in the exposition.
 */
export type RateClass = "ingress_events" | "write" | "read" | "unmatched";

/**
 * What the limiter counts against.
 *
 * `credential` — the bearer token presented, reduced to a hash. This is the
 * logical identity of the caller: MARKET's credential and MOVE's credential are
 * different subjects, and two callers behind one NAT are still different
 * subjects. The token is hashed and never stored or logged in the clear, the
 * same discipline session tokens already follow.
 *
 * `network` — the client address, hashed, used only when there is no credential
 * to attribute the request to. An unauthenticated caller is the one case where
 * the network address is the only identity available; it is the fallback, never
 * the primary key, because an address is neither stable for one caller nor
 * unique to one caller.
 *
 * Organization is deliberately *not* the key. Resolving a token to an
 * organization requires a session lookup, i.e. a database read before the
 * limiter — which would mean an unauthenticated flood still costs a query per
 * request, exactly what the limiter exists to prevent. A credential belongs to
 * one caller, so per-credential is the strictest limit obtainable without
 * paying that cost. Recorded as a deliberate scope in `docs/observability.md`.
 */
export type SubjectKind = "credential" | "network";

export interface RateLimitSubject {
  kind: SubjectKind;
  /** Hex sha256. Never the token, never the address. */
  hash: string;
}

export interface RateLimitKey {
  subject_kind: SubjectKind;
  subject_hash: string;
  rate_class: RateClass;
}

export interface RateLimitPolicy {
  /** Fixed window length. */
  windowMs: number;
  /** Requests allowed per subject per class per window. */
  limits: Readonly<Record<RateClass, number>>;
  /**
   * The per-address ceiling on credential traffic, as a multiple of the class
   * limit (F-RL-1). A credential bucket alone let one address present a new
   * garbage token on every request and get a fresh budget each time — 500 of
   * 500 allowed in the audit's measurement — and every one of those requests
   * still cost a session lookup. The ceiling is counted under its own key
   * namespace, so it never consumes the anonymous budget of the same address.
   * Optional so existing policies keep compiling; absent means
   * `DEFAULT_NETWORK_CEILING_FACTOR`.
   */
  networkCeilingFactor?: number;
}

/**
 * Ten callers' worth per address. Generous for the real topology (MARKET and
 * MOVE each call from a handful of addresses with one credential) and finite for
 * a token-rotation flood.
 */
export const DEFAULT_NETWORK_CEILING_FACTOR = 10;

/**
 * Defaults sized to be generous for the callers CORE actually has (two systems
 * and a small number of operators) and still finite. They are constructor
 * arguments, not constants read from the environment, because CORE does not read
 * configuration — the composition root decides.
 */
export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  windowMs: 60_000,
  limits: {
    // The event ingress is the one endpoint another system calls in volume.
    ingress_events: 600,
    write: 120,
    read: 300,
    // A caller probing paths that do not exist gets the tightest budget.
    unmatched: 60,
  },
};

/**
 * Templates that are never limited: the two liveness routes and the metrics
 * exposition. Throttling a health check makes an unhealthy deployment look
 * unhealthy for the wrong reason, and throttling the scraper blinds the
 * monitoring exactly when a flood is in progress.
 */
export const UNLIMITED_ROUTES: readonly string[] = ["/health", "/ready", "/metrics"];

export function rateClassFor(method: string, template: string | null): RateClass | null {
  if (template !== null && UNLIMITED_ROUTES.includes(template)) return null;
  if (template === null) return "unmatched";
  if (template === "/v1/events" && method === "POST") return "ingress_events";
  return method === "GET" ? "read" : "write";
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");


/**
 * Where the request came from, as the transport saw it.
 *
 * `peer` is the socket's remote address. `undefined` means an in-process caller
 * of `Router.handle()` (the tests, and nothing in production): there is no
 * socket, so the reported headers are the only address there is.
 * `network` is set by the Node adapter for every request that arrived on a
 * socket. A network request whose peer is unknown is NOT an in-process caller:
 * Node reports `remoteAddress` as `undefined` once the socket is destroyed, and
 * a client that sends its request and then resets the connection gets exactly
 * that (F-RL-1b, measured 40 of 40). Such a request is attributed to nobody —
 * the shared `unattributed` bucket — and never to the headers it sent.
 * `trustedProxies` are the addresses or CIDR ranges (`10.0.0.0/8`, `fd00::/8`)
 * whose forwarding headers CORE believes; `parseTrustedProxies` validates them.
 */
export interface ClientOrigin {
  readonly peer?: string;
  readonly network?: boolean;
  readonly trustedProxies?: readonly string[];
}

/** `::ffff:203.0.113.7` and `203.0.113.7` are one IPv4 caller. */
export function normalizeAddress(address: string): string {
  const trimmed = address.trim();
  return trimmed.toLowerCase().startsWith("::ffff:") && trimmed.includes(".")
    ? trimmed.slice(7)
    : trimmed;
}

/**
 * Parses `CORE_TRUSTED_PROXIES` entries: an IPv4 or IPv6 address, or one with a
 * `/prefix`. An entry that is neither throws, so a typo refuses start-up instead
 * of silently trusting nothing (or, worse, the wrong range).
 */
export function parseTrustedProxies(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const raw of entries) {
    const entry = raw.trim();
    if (entry.length === 0) continue;
    const slash = entry.indexOf("/");
    const address = normalizeAddress(slash === -1 ? entry : entry.slice(0, slash));
    const family = isIP(address);
    if (family === 0) throw new Error(`CORE_TRUSTED_PROXIES: not an IP address or CIDR range: ${JSON.stringify(entry)}`);
    const type = family === 4 ? "ipv4" : "ipv6";
    if (slash === -1) {
      list.addAddress(address, type);
      continue;
    }
    const prefixText = entry.slice(slash + 1);
    const prefix = Number(prefixText);
    const max = family === 4 ? 32 : 128;
    if (!/^\d{1,3}$/.test(prefixText) || prefix > max) {
      throw new Error(`CORE_TRUSTED_PROXIES: bad prefix length in ${JSON.stringify(entry)}`);
    }
    list.addSubnet(address, prefix, type);
  }
  return list;
}

const matchers = new WeakMap<readonly string[], BlockList>();

function isTrusted(list: BlockList, address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  return list.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The client address the limiter attributes to (F-RL-1).
 *
 * Before this, the first `x-forwarded-for` entry was believed from anyone, so
 * a caller that rotated the header got a fresh anonymous budget per request
 * (500 of 500 allowed in the audit's measurement). Now:
 *
 * - a socket peer that is not a trusted proxy *is* the client, and every
 *   forwarding header it sent is ignored;
 * - a trusted proxy's chain is read right to left, skipping trusted proxies,
 *   and the first untrusted entry is the client — entries further left are
 *   whatever the client chose to send;
 * - a trusted proxy that sent no usable chain is attributed to its own socket
 *   address. `x-real-ip` is not read here: it is a header the client can also
 *   send, and falling back to it re-opened the rotation bypass whenever the
 *   proxy forwarded an empty `x-forwarded-for` (review round 1);
 * - an in-process caller (no socket) keeps the old reading, because it has no
 *   other address and is CORE's own code;
 * - a network request with no known peer (the socket was already destroyed)
 *   has no address: it shares the `unattributed` bucket and its forwarding
 *   headers are ignored, so resetting the connection cannot choose a budget
 *   (F-RL-1b).
 */
export function clientAddress(headers: RequestHeaders, origin: ClientOrigin = {}): string | undefined {
  const reported = (): string | undefined =>
    headers.firstForwarded("x-forwarded-for") ??
    headers.firstForwarded("x-real-ip") ??
    headers.firstForwarded("x-client-ip");
  if (origin.peer === undefined) return origin.network === true ? undefined : reported();
  const peer = normalizeAddress(origin.peer);
  const entries = origin.trustedProxies ?? [];
  if (entries.length === 0) return peer;
  let list = matchers.get(entries);
  if (list === undefined) {
    list = parseTrustedProxies(entries);
    matchers.set(entries, list);
  }
  if (!isTrusted(list, peer)) return peer;
  const chain = headers.forwardedChain("x-forwarded-for").map(normalizeAddress);
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const entry = chain[i] as string;
    // A non-address entry (garbage, or "unknown") is not a client address:
    // stop and attribute to the trusted peer, never to what lies left of it.
    if (isIP(entry) === 0) return peer;
    if (!isTrusted(list, entry)) return entry;
  }
  return peer;
}

/**
 * The key a network budget is counted under. IPv4 is one address. IPv6 is its
 * /64: a single subscriber is normally handed a whole /64, so keying on the
 * full /128 let one host rotate source addresses inside its own prefix and get
 * a fresh anonymous budget (and a fresh credential ceiling) per request. The
 * prefix is taken from the expanded form, so `2001:DB8::1` and
 * `2001:db8:0:0::1` are one key. IPv4-mapped addresses (`::ffff:0:0/96`) key
 * on their IPv4 address; `::/96` and the NAT64 prefixes (`64:ff9b::/96`,
 * `64:ff9b:1::/48`) embed an IPv4 address in their low bits and key on the full
 * /128. Anything that is not an IP address (only the
 * in-process reading can produce one) is kept as it is.
 */
export function budgetKeyFor(address: string): string {
  if (isIP(address) !== 6) return address;
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone !== -1) text = text.slice(0, zone);
  // An embedded IPv4 tail (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) becomes two groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = text.slice(0, v4.index) + ((a << 8) | b).toString(16) + ":" + ((c << 8) | d).toString(16);
  }
  const [head, tail] = text.includes("::") ? (text.split("::") as [string, string]) : [text, null];
  const left = head === "" ? [] : head.split(":");
  const right = tail === null || tail === "" ? [] : tail.split(":");
  const groups = tail === null ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const full = groups.map((g) => g.padStart(4, "0"));
  // Ranges whose low 32 bits carry an IPv4 address are not a subscriber /64:
  // truncating them would put every mapped or translated IPv4 caller in one
  // bucket (and `::ffff:cb00:7105` in the same bucket as `::1`).
  const prefix96 = full.slice(0, 6).join(":");
  if (prefix96 === "0000:0000:0000:0000:0000:ffff") {
    // IPv4-mapped in hex form: the same caller as its dotted IPv4 form.
    const hi = Number.parseInt(full[6] as string, 16);
    const lo = Number.parseInt(full[7] as string, 16);
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  if (
    prefix96 === "0000:0000:0000:0000:0000:0000" || // ::/96, IPv4-compatible, ::1
    prefix96 === "0064:ff9b:0000:0000:0000:0000" || // NAT64 well-known prefix (RFC 6052)
    full.slice(0, 3).join(":") === "0064:ff9b:0001" // NAT64 local-use /48 (RFC 8215)
  ) {
    return full.join(":");
  }
  return `${full.slice(0, 4).join(":")}::/64`;
}

/**
 * Derives the subject without touching the database.
 *
 * A malformed or expired token still produces a `credential` subject: the
 * limiter's job is to bound how much work a caller can ask for, and finding out
 * that a token is invalid is itself work. Attributing invalid tokens to the
 * network subject would let a flood of garbage tokens share one budget with
 * every other anonymous caller. The flood is bounded instead by the per-address
 * ceiling, `ceilingSubjectFor` (F-RL-1).
 */
export function subjectFor(headers: RequestHeaders, origin: ClientOrigin = {}): RateLimitSubject {
  // Every read here goes through `RequestHeaders`, so the value has already been
  // checked as single and bounded: before milestone 26 this function narrowed a
  // repeated `authorization` to `[0]`, which meant the limiter could attribute a
  // budget to a different credential than the one `bearer()` authenticated.
  const authorization = headers.value("authorization");
  if (authorization && /^bearer\s+\S/i.test(authorization)) {
    return { kind: "credential", hash: sha256(authorization.replace(/^bearer\s+/i, "")) };
  }
  // A caller with neither a credential nor an attributable address shares one
  // bucket. That is the correct default: unattributable traffic is limited
  // together rather than being exempt.
  const address = clientAddress(headers, origin);
  return { kind: "network", hash: sha256(address === undefined ? "unattributed" : budgetKeyFor(address)) };
}

/**
 * The per-address ceiling every credential request is also counted against
 * (F-RL-1). A `network` subject under a `ceiling:` namespace, so it shares no
 * counter with the anonymous budget of the same address and needs no new
 * `subject_kind` in `rate_limit_counter`.
 */
export function ceilingSubjectFor(headers: RequestHeaders, origin: ClientOrigin = {}): RateLimitSubject {
  const address = clientAddress(headers, origin);
  return { kind: "network", hash: sha256(`ceiling:${address === undefined ? "unattributed" : budgetKeyFor(address)}`) };
}

export type RateLimitDecision =
  | { allowed: true; limit: number; remaining: number; reset_at: Date }
  | { allowed: false; limit: number; remaining: 0; retry_after_ms: number; reset_at: Date };

/**
 * The one operation a backend has to provide: add one to a window and say what
 * the total became.
 *
 * It returns the post-increment count rather than a boolean because the decision
 * belongs to the policy, not to the store, and because "read then write" is the
 * shape of the bug fixed as B-22 — two concurrent callers both reading 99 of 100
 * and both being allowed. Every implementation must make the increment and the
 * read one atomic step.
 */
export interface RateLimitWindowStore {
  hit(key: RateLimitKey, windowStart: Date): Promise<number>;
  /** Removes windows that ended before `before`. Called by the operator loop. */
  prune(before: Date): Promise<number>;
}

/**
 * Reference backend, and the one used with the memory persistence.
 *
 * Atomic because JavaScript execution is single-threaded: nothing can interleave
 * between the read and the write inside `hit`, which has no `await`. That is
 * enough for correctness within one process and is *not* enough across
 * processes — two instances each keep their own counters, so the effective limit
 * is the policy times the number of instances. Stated here rather than
 * discovered later: the Postgres store exists because that difference matters,
 * and the memory store must not be wired into a multi-instance deployment.
 */
/**
 * One row of the `rate_limit_counter` table, as the table declares it.
 *
 * The reference limiter used to hold `{count, window_start}` under a composed
 * string key, which modelled the primary key and left the table's other four
 * columns and **all three of its `CHECK` constraints** — `subject_kind_ck`,
 * `rate_class_ck`, `hits_ck` — unmodelled. Those three were recorded in
 * `tests/check-parity.test.ts` as unprobeable *because there was no row*; the
 * row is the fix, and the exemptions go with it (milestone 19).
 */
export interface RateLimitCounterRow {
  subject_kind: SubjectKind;
  subject_hash: string;
  rate_class: RateClass;
  window_start: string;
  hits: number;
  updated_at: string;
}

export class InMemoryRateLimitWindowStore implements RateLimitWindowStore {
  private readonly windows = new Map<string, RateLimitCounterRow>();

  /** See `InMemoryInbox` for why the clock is optional and defaults this way. */
  constructor(private readonly clock: Clock = { now: () => new Date() }) {}

  async hit(key: RateLimitKey, windowStart: Date): Promise<number> {
    const id = `${key.subject_kind}|${key.subject_hash}|${key.rate_class}|${windowStart.getTime()}`;
    const existing = this.windows.get(id);
    const hits = (existing?.hits ?? 0) + 1;
    putRow("rate_limit_counter", this.windows, id, {
      subject_kind: key.subject_kind,
      subject_hash: key.subject_hash,
      rate_class: key.rate_class,
      window_start: windowStart.toISOString(),
      hits,
      // The database's `updated_at` is not a column default: the adapter writes
      // it. Both backends now take it from the injected clock, so a test with a
      // fixed clock does not get wall-clock rows from one backend and fixed
      // rows from the other.
      updated_at: this.clock.now().toISOString(),
    });
    return hits;
  }

  async prune(before: Date): Promise<number> {
    let removed = 0;
    for (const [id, entry] of this.windows) {
      if (new Date(entry.window_start).getTime() < before.getTime()) {
        this.windows.delete(id);
        removed += 1;
      }
    }
    return removed;
  }
}

/**
 * Fixed-window counter.
 *
 * Fixed rather than sliding because a fixed window is one atomic statement and a
 * sliding window is a log of request timestamps per subject — durable state that
 * grows with traffic, for a smoothness nobody has asked for. The known cost is
 * the boundary burst: a caller can spend its budget at the end of one window and
 * again at the start of the next. That is documented, bounded at twice the limit,
 * and acceptable for protecting CORE from a runaway caller.
 */
export class RateLimiter {
  constructor(
    private readonly store: RateLimitWindowStore,
    private readonly clock: Clock,
    private readonly policy: RateLimitPolicy = DEFAULT_RATE_LIMIT_POLICY,
  ) {}

  /** The window a moment belongs to, aligned to the epoch so every instance agrees. */
  private windowStart(now: Date): Date {
    return new Date(Math.floor(now.getTime() / this.policy.windowMs) * this.policy.windowMs);
  }

  /** The ceiling's limit for a class: the class limit times the policy factor. */
  ceilingLimit(rateClass: RateClass): number {
    return this.policy.limits[rateClass] * (this.policy.networkCeilingFactor ?? DEFAULT_NETWORK_CEILING_FACTOR);
  }

  async check(
    subject: RateLimitSubject,
    rateClass: RateClass,
    limitOverride?: number,
  ): Promise<RateLimitDecision> {
    const limit = limitOverride ?? this.policy.limits[rateClass];
    const now = this.clock.now();
    const windowStart = this.windowStart(now);
    const resetAt = new Date(windowStart.getTime() + this.policy.windowMs);
    const count = await this.store.hit(
      { subject_kind: subject.kind, subject_hash: subject.hash, rate_class: rateClass },
      windowStart,
    );
    if (count > limit) {
      // Counted even when refused, so a caller that keeps hammering stays
      // refused for the rest of the window rather than being let back in by its
      // own excess.
      return {
        allowed: false,
        limit,
        remaining: 0,
        retry_after_ms: Math.max(0, resetAt.getTime() - now.getTime()),
        reset_at: resetAt,
      };
    }
    return { allowed: true, limit, remaining: limit - count, reset_at: resetAt };
  }
}

/**
 * The refusal.
 *
 * `rate_limited` is a first-class error code with status 429 and `retryable:
 * true`, not a repurposed `unavailable` and certainly not a domain error: a
 * caller must be able to tell "you asked too often, wait" from "the system is
 * broken" and from "your request was wrong". The message carries no subject, no
 * hash and no address — the caller already knows who it is, and anyone else
 * reading the response must not learn it.
 */
export const rateLimited = (decision: Extract<RateLimitDecision, { allowed: false }>): CoreError =>
  new CoreError(
    "rate_limited",
    "rate limit exceeded for this credential and route class",
    {
      // Milliseconds here and whole seconds on the header, from the same
      // decision. Two precisions of one measured duration is not two sources
      // of truth — both are computed from `decision.retry_after_ms` and
      // neither can move without the other — and the detail is published, so
      // dropping it to make the point would be a breaking change to callers
      // for a tidiness this milestone did not need.
      retry_after_ms: decision.retry_after_ms,
      limit: decision.limit,
    },
    retryAfterSeconds(decision.retry_after_ms),
  );

/**
 * Seconds, rounded up, per RFC 9110, with a floor of 1: a `retry-after` of `0`
 * invites an immediate retry that would be refused again.
 */
export const retryAfterSeconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

/**
 * The budget headers, advertised on every answer whether the request was
 * allowed or refused.
 *
 * **Not** `retry-after`. That header used to be written here for a refusal,
 * which put it a long way from the `retryable` flag in the body that means the
 * same thing — and the two disagreed elsewhere in CORE for a whole milestone
 * (B-44). It is now rendered from `CoreError.retryAfterSeconds`, which
 * `rateLimited` sets from this same decision, so the header and the flag come
 * from one field and the router merges it like any other refusal's.
 */
export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  return {
    "x-ratelimit-limit": String(decision.limit),
    "x-ratelimit-remaining": String(decision.remaining),
    "x-ratelimit-reset": String(Math.ceil(decision.reset_at.getTime() / 1000)),
  };
}
