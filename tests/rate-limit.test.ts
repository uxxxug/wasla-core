/**
 * Milestone 8, second half: refusing a caller that asks too often.
 *
 * The properties that matter are not "a counter exists":
 *
 * 1. **The refusal is a refusal.** 429, a `retry-after` the caller can obey, a
 *    distinct error code, and retryable — not a 500 that looks like CORE broke,
 *    and not a domain error that looks like the request was wrong.
 * 2. **A refused request costs nothing and changes nothing.** No fulfillment, no
 *    ledger entry, no outbox row, no inbound event, no audit entry, no
 *    notification. A limiter that refuses *after* the work has happened has
 *    protected nobody.
 * 3. **Concurrency cannot walk through the limit.** This is the B-22 shape: read
 *    the counter, decide, then write. Two callers reading 99 of 100 and both
 *    being allowed. Asserted on real Postgres with a real pool, because that is
 *    the only place the interleaving exists.
 * 4. **The subject is the caller, not the machine.** Two credentials from one
 *    address are two budgets; the address is only the fallback when there is no
 *    credential at all.
 * 5. **The workers are untouched.** Background work is nobody's request.
 *
 * Postgres is not optional for the concurrency test: an in-memory store is
 * atomic because the runtime is single-threaded, which proves nothing about the
 * database. Both backends are asserted for everything else, so a permissive
 * memory double cannot certify a bug (B-12).
 */
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { parseHeaders } from "../src/platform/http/headers.js";
import { makeEvent } from "../src/platform/eventing/envelope.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import {
  budgetKeyFor,
  ceilingSubjectFor,
  clientAddress,
  parseTrustedProxies,
  DEFAULT_NETWORK_CEILING_FACTOR,
  DEFAULT_RATE_LIMIT_POLICY,
  rateClassFor,
  subjectFor,
  UNLIMITED_ROUTES,
  type RateLimitPolicy,
} from "../src/platform/http/rate-limit.js";

const url = process.env.DATABASE_URL;

const TABLES = `rate_limit_counter, notification, notification_recipient, membership,
  session, principal, identity_link, identity, fulfillment, ledger_entry,
  ledger_transaction, payment_authorization, wallet, usage_record,
  subscription_period, subscription, plan_grant, plan, event_delivery,
  event_subscription, inbound_event, organization, outbox, inbox,
  idempotency_key, audit_entry`;

/** Small limits so a test can reach them without issuing hundreds of requests. */
const TIGHT: RateLimitPolicy = {
  windowMs: 60_000,
  limits: { ingress_events: 3, write: 3, read: 2, unmatched: 2 },
};

interface Backend {
  name: string;
  open(clock: FixedClock): Promise<{ store: Persistence; close(): Promise<void> }>;
  truncate(): Promise<void>;
}

const backends: Backend[] = [
  {
    name: "in-memory",
    async open(clock) {
      return { store: memoryPersistence(clock), async close() {} };
    },
    async truncate() {},
  },
];

if (url) {
  backends.push({
    name: "postgres",
    async open(clock) {
      const { Pool } = await import("pg");
      // max > 1 deliberately: a single connection would serialise the
      // concurrency test into the very sequence it is meant to break.
      const pool = new Pool({ connectionString: url, max: 12 });
      return {
        store: postgresPersistence(pool as never, clock),
        async close() {
          await pool.end();
        },
      };
    },
    async truncate() {
      const { Pool } = await import("pg");
      const pool = new Pool({ connectionString: url, max: 1 });
      try {
        await pool.query(`truncate ${TABLES} restart identity cascade`);
      } finally {
        await pool.end();
      }
    },
  });
}

describe("rate limit policy", () => {
  it("classifies routes by what they cost, and exempts liveness and metrics", () => {
    expect(rateClassFor("POST", "/v1/events")).toBe("ingress_events");
    expect(rateClassFor("GET", "/v1/fulfillments/:fulfillment_id")).toBe("read");
    expect(rateClassFor("POST", "/v1/organizations")).toBe("write");
    // An unknown path is attacker-controlled and gets the tightest budget, but is
    // still counted — probing must not be free.
    expect(rateClassFor("GET", null)).toBe("unmatched");
    for (const template of UNLIMITED_ROUTES) {
      expect(rateClassFor("GET", template)).toBe(null);
    }
  });

  it("keys on the credential, and falls back to the address only without one", () => {
    const token = `tok-${randomUUID()}`;
    const a = subjectFor(parseHeaders({ authorization: `Bearer ${token}` }));
    const b = subjectFor(parseHeaders({ authorization: `bearer ${token}`, "x-forwarded-for": "203.0.113.9" }));
    // Same credential, different address: one subject. The address does not
    // participate when a credential is present.
    expect(a).toEqual(b);
    expect(a.kind).toBe("credential");
    // The token never appears in the key.
    expect(a.hash).not.toContain(token);
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);

    const other = subjectFor(parseHeaders({ authorization: `Bearer tok-${randomUUID()}` }));
    expect(other.hash).not.toBe(a.hash);

    const network = subjectFor(parseHeaders({ "x-forwarded-for": "203.0.113.9, 70.41.3.18" }));
    expect(network.kind).toBe("network");
    // The first hop is the client; the rest is proxy chain.
    expect(network.hash).toBe(subjectFor(parseHeaders({ "x-real-ip": "203.0.113.9" })).hash);
    // Nothing to attribute at all is still a subject, not an exemption.
    expect(subjectFor(parseHeaders({})).kind).toBe("network");
  });

  it("ignores forwarding headers from a peer that is not a trusted proxy (F-RL-1)", () => {
    const headers = parseHeaders({ "x-forwarded-for": "10.9.9.9", "x-real-ip": "10.8.8.8" });
    expect(clientAddress(headers, { peer: "203.0.113.5" })).toBe("203.0.113.5");
    expect(clientAddress(headers, { peer: "::ffff:203.0.113.5" })).toBe("203.0.113.5");
    // Rotating the header from one peer is one subject, not one per value.
    const subjects = new Set(
      Array.from({ length: 50 }, (_, i) =>
        subjectFor(parseHeaders({ "x-forwarded-for": `10.0.0.${i}` }), { peer: "203.0.113.5" }).hash,
      ),
    );
    expect(subjects.size).toBe(1);
  });

  it("reads a trusted proxy's chain right to left and stops at the first untrusted entry", () => {
    const trustedProxies = ["10.0.0.1", "10.0.0.2"];
    const headers = parseHeaders({ "x-forwarded-for": "6.6.6.6, 198.51.100.9, 10.0.0.2" });
    // 6.6.6.6 is whatever the client wrote; 198.51.100.9 is what the trusted hop saw.
    expect(clientAddress(headers, { peer: "10.0.0.1", trustedProxies })).toBe("198.51.100.9");
    expect(clientAddress(parseHeaders({}), { peer: "10.0.0.1", trustedProxies })).toBe("10.0.0.1");
  });

  it("attributes a trusted proxy with an empty chain to the proxy, never to x-real-ip (review round 1)", () => {
    const trustedProxies = ["10.0.0.1"];
    const origin = { peer: "10.0.0.1", trustedProxies };
    expect(clientAddress(parseHeaders({ "x-real-ip": "198.51.100.4" }), origin)).toBe("10.0.0.1");
    expect(clientAddress(parseHeaders({ "x-forwarded-for": "", "x-real-ip": "198.51.100.4" }), origin)).toBe("10.0.0.1");
    expect(clientAddress(parseHeaders({ "x-client-ip": "198.51.100.4" }), origin)).toBe("10.0.0.1");
    // Rotating x-real-ip behind an empty chain is one subject, not one per value.
    const subjects = new Set(
      Array.from({ length: 50 }, (_, i) =>
        subjectFor(parseHeaders({ "x-forwarded-for": "", "x-real-ip": `198.51.100.${i}` }), origin).hash,
      ),
    );
    expect(subjects.size).toBe(1);
  });

  it("stops at a chain entry that is not an address and attributes to the trusted peer", () => {
    const origin = { peer: "10.0.0.1", trustedProxies: ["10.0.0.0/24"] };
    expect(clientAddress(parseHeaders({ "x-forwarded-for": "198.51.100.9, unknown" }), origin)).toBe("10.0.0.1");
    expect(clientAddress(parseHeaders({ "x-forwarded-for": "198.51.100.9, junk, 10.0.0.2" }), origin)).toBe("10.0.0.1");
  });

  it("trusts CIDR ranges for IPv4 and IPv6, and IPv4-mapped peers (review round 1)", () => {
    const trustedProxies = ["10.0.0.0/8", "fd00::/8", "192.0.2.10"];
    const xff = parseHeaders({ "x-forwarded-for": "198.51.100.9, 10.200.3.4" });
    expect(clientAddress(xff, { peer: "10.17.0.3", trustedProxies })).toBe("198.51.100.9");
    expect(clientAddress(xff, { peer: "::ffff:10.17.0.3", trustedProxies })).toBe("198.51.100.9");
    expect(clientAddress(xff, { peer: "fd12:3456::1", trustedProxies })).toBe("198.51.100.9");
    expect(clientAddress(xff, { peer: "192.0.2.10", trustedProxies })).toBe("198.51.100.9");
    // Outside every range: the peer is the client and the chain is ignored.
    expect(clientAddress(xff, { peer: "11.0.0.1", trustedProxies })).toBe("11.0.0.1");
    expect(clientAddress(xff, { peer: "192.0.2.11", trustedProxies })).toBe("192.0.2.11");
    expect(clientAddress(xff, { peer: "fe80::1", trustedProxies })).toBe("fe80::1");
    // A mapped chain entry inside a range is skipped like the plain form.
    const mapped = parseHeaders({ "x-forwarded-for": "198.51.100.9, ::ffff:10.1.1.1" });
    expect(clientAddress(mapped, { peer: "10.0.0.1", trustedProxies })).toBe("198.51.100.9");
  });

  it("refuses a CORE_TRUSTED_PROXIES entry that is not an address or range", () => {
    expect(() => parseTrustedProxies(["10.0.0.0/8", " "])).not.toThrow();
    for (const bad of ["render", "10.0.0.0/33", "fd00::/129", "10.0.0.0/", "10.0.0.0/8x", "10.0.0/8", "*"]) {
      expect(() => parseTrustedProxies([bad]), bad).toThrow(/CORE_TRUSTED_PROXIES/);
    }
  });

  it("keeps the reported address for an in-process caller with no socket", () => {
    expect(clientAddress(parseHeaders({ "x-forwarded-for": "198.51.100.7, 10.0.0.1" }))).toBe("198.51.100.7");
  });

  it("never reads forwarding headers for a network request whose peer is unknown (F-RL-1b)", () => {
    // Node reports `remoteAddress` as undefined once the socket is destroyed; that
    // is a network caller, not an in-process one, and must not choose its budget.
    const rotated = (i: number) => parseHeaders({ "x-forwarded-for": `198.51.100.${i}`, "x-real-ip": `192.0.2.${i}` });
    expect(clientAddress(rotated(1), { network: true })).toBeUndefined();
    expect(clientAddress(rotated(1), { network: true, trustedProxies: ["10.0.0.0/8"] })).toBeUndefined();
    const hashes = new Set<string>();
    const ceilings = new Set<string>();
    for (let i = 0; i < 20; i += 1) {
      hashes.add(subjectFor(rotated(i), { network: true }).hash);
      ceilings.add(ceilingSubjectFor(parseHeaders({ authorization: `Bearer t${i}`, "x-forwarded-for": `198.51.100.${i}` }), { network: true }).hash);
    }
    expect(hashes.size).toBe(1);
    expect(ceilings.size).toBe(1);
  });

  it("counts an IPv6 caller by its /64, so rotating inside the prefix gets no new budget", () => {
    expect(budgetKeyFor("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002::/64");
    expect(budgetKeyFor("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe("2001:0db8:0001:0002::/64");
    expect(budgetKeyFor("2001:db8:1:2:0:0:0:9")).toBe("2001:0db8:0001:0002::/64");
    expect(budgetKeyFor("2001:db8:1:3::1")).toBe("2001:0db8:0001:0003::/64");
    expect(budgetKeyFor("::1")).toBe("0000:0000:0000:0000:0000:0000:0000:0001");
    expect(budgetKeyFor("fe80::1%eth0")).toBe("fe80:0000:0000:0000::/64");
    expect(budgetKeyFor("64:ff9b::192.0.2.1")).toBe("0064:ff9b:0000:0000:0000:0000:c000:0201");
    expect(budgetKeyFor("203.0.113.5")).toBe("203.0.113.5");
  });

  it("does not collapse IPv6 ranges that embed an IPv4 address into one /64", () => {
    // IPv4-mapped, hex form: the same key as the dotted IPv4 caller, not `::1`'s.
    expect(budgetKeyFor("::ffff:cb00:7105")).toBe("203.0.113.5");
    expect(budgetKeyFor("::FFFF:CB00:7105")).toBe("203.0.113.5");
    expect(budgetKeyFor("::ffff:cb00:7105")).not.toBe(budgetKeyFor("::1"));
    expect(budgetKeyFor("::ffff:cb00:7105")).not.toBe(budgetKeyFor("::ffff:cb00:7106"));
    // NAT64 well-known and local-use prefixes: one key per translated IPv4 caller.
    expect(budgetKeyFor("64:ff9b::192.0.2.1")).not.toBe(budgetKeyFor("64:ff9b::192.0.2.2"));
    expect(budgetKeyFor("64:ff9b::c000:201")).toBe(budgetKeyFor("64:ff9b::192.0.2.1"));
    expect(budgetKeyFor("64:ff9b:1::c000:201")).not.toBe(budgetKeyFor("64:ff9b:1::c000:202"));
    // IPv4-compatible / ::/96 is not one bucket with loopback.
    expect(budgetKeyFor("::cb00:7105")).not.toBe(budgetKeyFor("::1"));
    // A neighbouring ordinary prefix still buckets by /64.
    expect(budgetKeyFor("64:ff9b:2::1")).toBe(budgetKeyFor("64:ff9b:2::2"));
    expect(budgetKeyFor("not-an-address")).toBe("not-an-address");
    const none = parseHeaders({});
    const a = subjectFor(none, { peer: "2001:db8:1:2::1" });
    const b = subjectFor(none, { peer: "2001:db8:1:2:abcd::7" });
    const other = subjectFor(none, { peer: "2001:db8:1:3::1" });
    expect(a.hash).toBe(b.hash);
    expect(a.hash).not.toBe(other.hash);
    const bearer = parseHeaders({ authorization: "Bearer t" });
    expect(ceilingSubjectFor(bearer, { peer: "2001:db8:1:2::1" }).hash).toBe(ceilingSubjectFor(bearer, { peer: "2001:db8:1:2::2" }).hash);
    // IPv4 stays one address.
    expect(subjectFor(none, { peer: "203.0.113.5" }).hash).not.toBe(subjectFor(none, { peer: "203.0.113.6" }).hash);
  });

  it("puts the ceiling in its own namespace, apart from the anonymous budget", () => {
    const headers = parseHeaders({ authorization: "Bearer t" });
    const origin = { peer: "203.0.113.5" };
    const ceiling = ceilingSubjectFor(headers, origin);
    const anonymous = subjectFor(parseHeaders({}), origin);
    expect(ceiling.kind).toBe("network");
    expect(ceiling.hash).not.toBe(anonymous.hash);
    expect(DEFAULT_NETWORK_CEILING_FACTOR).toBeGreaterThan(1);
  });

  it("ships defaults that are finite and tightest where the path is unknown", () => {
    for (const limit of Object.values(DEFAULT_RATE_LIMIT_POLICY.limits)) {
      expect(limit).toBeGreaterThan(0);
      expect(Number.isFinite(limit)).toBe(true);
    }
    expect(DEFAULT_RATE_LIMIT_POLICY.limits.unmatched).toBeLessThan(
      DEFAULT_RATE_LIMIT_POLICY.limits.read,
    );
    expect(DEFAULT_RATE_LIMIT_POLICY.limits.ingress_events).toBeGreaterThan(
      DEFAULT_RATE_LIMIT_POLICY.limits.write,
    );
  });
});

describe.each(backends)("ingress rate limiting on $name", (backend) => {
  let core: CoreApp;
  let store: Persistence;
  let clock: FixedClock;
  let close: () => Promise<void>;
  let organizationId: string;

  beforeEach(async () => {
    await backend.truncate();
    clock = new FixedClock();
    const opened = await backend.open(clock);
    store = opened.store;
    close = opened.close;
    core = createCoreApp({ clock, persistence: store, rateLimitPolicy: TIGHT });
    const org = await core.organization.create({
      name: "Limited Co",
      country_code: "SA",
      correlation_id: randomUUID(),
    });
    organizationId = org.organization_id;
    return async () => {
      await close();
    };
  });

  async function serviceToken(serviceName = "wasla-market"): Promise<string> {
    const registered = await core.identity.registerIdentity({
      channel_type: "partner_api",
      external_id: `${serviceName}-${randomUUID()}`,
      display_name: serviceName,
      service_name: serviceName,
      correlation_id: randomUUID(),
    });
    await core.identity.grantMembership({
      principal_id: registered.principal.principal_id,
      organization_id: organizationId,
      roles: ["service"],
      correlation_id: randomUUID(),
    });
    const issued = await core.identity.issueSession({
      principal_id: registered.principal.principal_id,
      channel_type: "partner_api",
      correlation_id: randomUUID(),
    });
    return issued.token;
  }

  function orderEvent(reference: string) {
    return makeEvent({
      event_type: "market.order.created",
      version: 1,
      producer: "wasla-market",
      occurred_at: clock.now(),
      correlation_id: randomUUID(),
      entity_type: "order",
      entity_id: reference,
      payload: {
        organization_id: organizationId,
        order_id: reference,
        requested_service: "delivery",
      },
    });
  }

  const post = (token: string, reference = `mkt-${randomUUID()}`) =>
    core.router.handle({
      method: "POST",
      url: "/v1/events",
      body: orderEvent(reference),
      headers: { authorization: `Bearer ${token}` },
    });

  it("allows up to the limit, refuses past it with 429 and usable retry timing", async () => {
    const token = await serviceToken();

    for (let i = 1; i <= TIGHT.limits.ingress_events; i++) {
      const res = await post(token);
      expect(res.status, `request ${i} of the budget`).toBe(202);
      expect(res.headers?.["x-ratelimit-limit"]).toBe(String(TIGHT.limits.ingress_events));
      expect(res.headers?.["x-ratelimit-remaining"]).toBe(
        String(TIGHT.limits.ingress_events - i),
      );
      // No `retry-after` while the caller is inside its budget: advertising one
      // would tell a well-behaved client to slow down for no reason.
      expect(res.headers?.["retry-after"]).toBeUndefined();
    }

    const refused = await post(token);
    expect(refused.status).toBe(429);
    // Not 500, not 400, not a domain code: the caller must be able to tell
    // "wait" from "broken" from "wrong".
    expect(refused.body).toMatchObject({ code: "rate_limited", retryable: true });
    expect(String((refused.body as { message: string }).message)).not.toMatch(/[0-9a-f]{40}/);
    const retryAfter = Number(refused.headers?.["retry-after"]);
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter * 1000).toBeLessThanOrEqual(TIGHT.windowMs);
    expect(refused.headers?.["x-ratelimit-remaining"]).toBe("0");

    // The refusal is counted, by class and subject kind only.
    expect(
      core.metrics.counterValue("core_http_rate_limited_total", {
        rate_class: "ingress_events",
        subject_kind: "credential",
      }),
    ).toBe(1);
    expect(
      core.metrics.counterValue("core_http_requests_total", {
        route: "/v1/events",
        method: "post",
        status: "429",
      }),
    ).toBe(1);
  });

  it("lets the caller back in when the window it was told to wait for has passed", async () => {
    const token = await serviceToken();
    for (let i = 0; i < TIGHT.limits.ingress_events; i++) await post(token);
    const refused = await post(token);
    expect(refused.status).toBe(429);

    // Obeying `retry-after` must actually work, otherwise the header is a lie.
    clock.advance(Number(refused.headers?.["retry-after"]) * 1000);
    expect((await post(token)).status).toBe(202);
  });

  it("changes no state at all when it refuses", async () => {
    const token = await serviceToken();
    for (let i = 0; i < TIGHT.limits.ingress_events; i++) await post(token);

    const snapshot = async () => ({
      inbound: (await store.inbound.all()).length,
      outbox: (await store.outbox.all()).length,
      inbox: await store.inbox.size(),
      audit: (await store.audit.entries()).length,
      notifications: JSON.stringify(await store.notification.counts()),
      deliveries: JSON.stringify(await store.delivery.counts()),
      fulfillments: (await store.fulfillment.all()).length,
      transactions: (await store.money.transactions()).length,
      authorizations: (await store.money.allAuthorizations()).length,
    });

    const before = await snapshot();
    const reference = `mkt-refused-${randomUUID()}`;
    const refused = await post(token, reference);
    expect(refused.status).toBe(429);
    expect(await snapshot()).toEqual(before);
    // Specifically: the event was not durably accepted under another name, so a
    // later replay is a first delivery and not a duplicate.
    expect(await core.fulfillment.findByOrderReference(reference)).toBeUndefined();

    // And the refusal did not consume the idempotency of the request: the same
    // event, sent inside a fresh window, is accepted normally.
    clock.advance(TIGHT.windowMs);
    expect((await post(token, reference)).status).toBe(202);
    expect((await store.inbound.all()).length).toBe(before.inbound + 1);
  });

  it("gives each credential its own budget", async () => {
    const market = await serviceToken("wasla-market");
    const move = await serviceToken("wasla-move");
    for (let i = 0; i < TIGHT.limits.ingress_events; i++) await post(market);
    expect((await post(market)).status).toBe(429);

    // A second caller must not be punished for the first one's traffic — and
    // both are behind the same reported address here, which is exactly the case
    // an address-keyed limiter would get wrong.
    const other = await core.router.handle({
      method: "POST",
      url: "/v1/events",
      body: orderEvent(`mkt-${randomUUID()}`),
      headers: { authorization: `Bearer ${move}`, "x-forwarded-for": "203.0.113.9" },
    });
    // MOVE may not assert a market event, but it was *reached*: 403 from the
    // handler, not 429 from the limiter.
    expect(other.status).toBe(403);
  });

  it("keeps route classes apart", async () => {
    const token = await serviceToken();
    // Exhaust `read` against a route that exists.
    for (let i = 0; i < TIGHT.limits.read; i++) {
      await core.router.handle({
        method: "GET",
        url: "/v1/event-deliveries/undelivered",
        headers: { authorization: `Bearer ${token}` },
      });
    }
    const refusedRead = await core.router.handle({
      method: "GET",
      url: "/v1/event-deliveries/undelivered",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(refusedRead.status).toBe(429);
    expect(refusedRead.headers?.["x-ratelimit-limit"]).toBe(String(TIGHT.limits.read));

    // Ingress is a different budget: a reporting client exhausting its reads must
    // not stop MARKET from delivering events.
    expect((await post(token)).status).toBe(202);
  });

  it("never refuses liveness or the metrics scrape", async () => {
    const token = await serviceToken();
    for (const path of UNLIMITED_ROUTES) {
      for (let i = 0; i < 12; i++) {
        const res = await core.router.handle({
          method: "GET",
          url: path,
          headers: { authorization: `Bearer ${token}` },
        });
        expect(res.status, `${path} on attempt ${i}`).not.toBe(429);
        // Nothing to advertise: these routes have no budget at all.
        expect(res.headers?.["x-ratelimit-limit"]).toBeUndefined();
      }
    }
  });

  it("does not throttle the background workers", async () => {
    const token = await serviceToken();
    // Fill the ingress budget with accepted events, then exhaust it.
    for (let i = 0; i < TIGHT.limits.ingress_events; i++) await post(token);
    expect((await post(token)).status).toBe(429);

    // The workers are invoked directly and never pass through the router, so a
    // caller flooding the edge cannot stop CORE from finishing work it has
    // already accepted responsibility for.
    expect(await core.dispatcher.drainOnce()).toMatchObject({
      processed: TIGHT.limits.ingress_events,
    });
    expect((await core.publisher.drainOnce()).published).toBeGreaterThan(0);
    await core.deliveries.drainOnce();
    await core.notificationDispatcher.drainOnce();
    // The worker counters moved while the edge was refusing.
    expect(
      core.metrics.counterValue("core_worker_outcomes_total", {
        worker: "inbound_dispatcher",
        outcome: "completed",
      }),
    ).toBe(TIGHT.limits.ingress_events);
  });

  it("attributes an unauthenticated flood to the network, not to a credential", async () => {
    for (let i = 0; i < TIGHT.limits.read; i++) {
      await core.router.handle({
        method: "GET",
        url: "/v1/event-deliveries/undelivered",
        headers: { "x-forwarded-for": "198.51.100.7" },
      });
    }
    const refused = await core.router.handle({
      method: "GET",
      url: "/v1/event-deliveries/undelivered",
      headers: { "x-forwarded-for": "198.51.100.7" },
    });
    // 429 before 401: an unauthenticated flood must be cheap to refuse, and
    // rejecting it earlier than authentication is the point.
    expect(refused.status).toBe(429);
    expect(
      core.metrics.counterValue("core_http_rate_limited_total", {
        rate_class: "read",
        subject_kind: "network",
      }),
    ).toBe(1);
    // The address is not in the exposition, hashed or otherwise.
    const exposition = core.metrics.render();
    expect(exposition).not.toContain("198.51.100.7");
    expect(exposition).not.toMatch(/[0-9a-f]{64}/);
  });

  it("bounds a garbage-token flood from one address by the ceiling (F-RL-1)", async () => {
    // Before the ceiling every distinct token was a fresh budget: 500 of 500
    // allowed in the audit's measurement. Now one address gets at most the
    // class limit times the factor, however many tokens it invents.
    const ceiling = TIGHT.limits.read * DEFAULT_NETWORK_CEILING_FACTOR;
    const statuses: number[] = [];
    for (let i = 0; i < ceiling + 5; i++) {
      const res = await core.router.handle({
        method: "GET",
        url: "/v1/event-deliveries/undelivered",
        headers: { authorization: `Bearer garbage-${i}` },
        peer: "203.0.113.50",
      });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
    expect(statuses.slice(0, ceiling).every((s) => s === 401)).toBe(true);
    expect(
      core.metrics.counterValue("core_http_rate_limited_total", {
        rate_class: "read",
        subject_kind: "network",
      }),
    ).toBe(5);
    // Another address is not affected by the first one's flood.
    const other = await core.router.handle({
      method: "GET",
      url: "/v1/event-deliveries/undelivered",
      headers: { authorization: "Bearer garbage-other" },
      peer: "203.0.113.51",
    });
    expect(other.status).toBe(401);
  });

  it("does not let a direct caller choose its budget with x-forwarded-for (F-RL-1)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < TIGHT.limits.read + 3; i++) {
      const res = await core.router.handle({
        method: "GET",
        url: "/v1/event-deliveries/undelivered",
        headers: { "x-forwarded-for": `10.0.0.${i}` },
        peer: "203.0.113.60",
      });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
  });

  it("spends the credential budget on a request the ceiling refuses (documented, review round 1)", async () => {
    const ceiling = TIGHT.limits.read * DEFAULT_NETWORK_CEILING_FACTOR;
    const read = (authorization: string, peer: string) =>
      core.router.handle({ method: "GET", url: "/v1/event-deliveries/undelivered", headers: { authorization }, peer });
    for (let i = 0; i < ceiling; i++) await read(`Bearer fill-${i}`, "203.0.113.80");
    const refused = 1; // the read limit in TIGHT is 2
    for (let i = 0; i < refused; i++) expect((await read("Bearer same", "203.0.113.80")).status).toBe(429);
    // From an address under its ceiling, the same credential has already lost
    // the units the ceiling refused: remaining = limit - refused - this one.
    const elsewhere = await read("Bearer same", "203.0.113.81");
    expect(elsewhere.status).toBe(401);
    expect(elsewhere.headers?.["x-ratelimit-remaining"]).toBe(String(TIGHT.limits.read - refused - 1));
  });

  it("limits a trusted proxy's empty chain by the proxy, however x-real-ip rotates (review round 1)", async () => {
    const proxied = createCoreApp({ clock, persistence: store, rateLimitPolicy: TIGHT, trustedProxies: ["10.0.0.0/8"] });
    const statuses: number[] = [];
    for (let i = 0; i < TIGHT.limits.read + 3; i++) {
      const res = await proxied.router.handle({
        method: "GET",
        url: "/v1/event-deliveries/undelivered",
        headers: { "x-forwarded-for": "", "x-real-ip": `198.51.100.${i}` },
        peer: "10.4.0.9",
      });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429)).toHaveLength(3);
    // Behind the same range, a forwarded client gets its own budget.
    const forwarded = await proxied.router.handle({
      method: "GET",
      url: "/v1/event-deliveries/undelivered",
      headers: { "x-forwarded-for": "198.51.100.200" },
      peer: "10.4.0.9",
    });
    expect(forwarded.status).not.toBe(429);
  });

  it("a valid credential is unaffected by the ceiling below its own limit", async () => {
    const token = await serviceToken();
    for (let i = 1; i <= TIGHT.limits.ingress_events; i++) {
      const res = await core.router.handle({
        method: "POST",
        url: "/v1/events",
        body: orderEvent(`mkt-${randomUUID()}`),
        headers: { authorization: `Bearer ${token}` },
        peer: "203.0.113.70",
      });
      expect(res.status).not.toBe(429);
    }
  });

  it("counts a probe of paths that do not exist", async () => {
    for (let i = 0; i < TIGHT.limits.unmatched; i++) {
      const res = await core.router.handle({ method: "GET", url: `/v1/does-not-exist-${i}` });
      expect(res.status).toBe(404);
    }
    const refused = await core.router.handle({ method: "GET", url: "/v1/does-not-exist-final" });
    expect(refused.status).toBe(429);
    // Every probe shares one series and one budget: the path is never a label.
    expect(core.metrics.render()).not.toContain("does-not-exist");
  });
});

describe.runIf(url)("rate limiting under real concurrency", () => {
  it("admits exactly the limit when every request arrives at once", async () => {
    // The B-22 shape, on the database that has to survive it. Read-decide-write
    // would let more than `limit` through here; a single atomic upsert cannot.
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url, max: 16 });
    try {
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock();
      const store = postgresPersistence(pool as never, clock);
      const limit = 5;
      const core = createCoreApp({
        clock,
        persistence: store,
        rateLimitPolicy: { windowMs: 60_000, limits: { ...TIGHT.limits, read: limit } },
      });

      // Issued before anything is awaited, so they genuinely interleave.
      const attempts = 40;
      const inFlight = Array.from({ length: attempts }, () =>
        core.router.handle({
          method: "GET",
          url: "/v1/event-deliveries/undelivered",
          headers: { authorization: "Bearer flood-credential" },
        }),
      );
      const results = await Promise.all(inFlight);

      const refused = results.filter((r) => r.status === 429).length;
      const admitted = attempts - refused;
      // Exactly, not approximately.
      expect(admitted).toBe(limit);
      expect(refused).toBe(attempts - limit);
      // The counter agrees with the responses.
      const { rows } = await pool.query<{ hits: string }>(
        `select hits from rate_limit_counter where rate_class = 'read' and subject_kind = 'credential'`,
      );
      expect(rows).toHaveLength(1);
      expect(Number(rows[0]!.hits)).toBe(attempts);
      // The per-address ceiling (F-RL-1) is counted only for requests the
      // credential bucket admitted, so it holds exactly the admitted count.
      const ceiling = await pool.query<{ hits: string }>(
        `select hits from rate_limit_counter where rate_class = 'read' and subject_kind = 'network'`,
      );
      expect(ceiling.rows).toHaveLength(1);
      expect(Number(ceiling.rows[0]!.hits)).toBe(limit);
      expect(
        core.metrics.counterValue("core_http_rate_limited_total", {
          rate_class: "read",
          subject_kind: "credential",
        }),
      ).toBe(refused);
    } finally {
      await pool.end();
    }
  });

  it("counts each window separately and prunes the ones that have passed", async () => {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url, max: 4 });
    try {
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock();
      const store = postgresPersistence(pool as never, clock);
      const core = createCoreApp({ clock, persistence: store, rateLimitPolicy: TIGHT });

      for (let i = 0; i < TIGHT.limits.unmatched + 2; i++) {
        await core.router.handle({ method: "GET", url: "/v1/nope" });
      }
      clock.advance(TIGHT.windowMs);
      expect((await core.router.handle({ method: "GET", url: "/v1/nope" })).status).toBe(404);

      const windows = await pool.query(`select window_start, hits from rate_limit_counter`);
      expect(windows.rows).toHaveLength(2);

      // Old windows are removable without touching the live one: the table does
      // not grow for ever, and pruning is an operator loop, not a request cost.
      const removed = await store.rateLimit.prune(new Date(clock.now().getTime()));
      expect(removed).toBe(1);
      const left = await pool.query(`select count(*)::int as n from rate_limit_counter`);
      expect(left.rows[0]!.n).toBe(1);
    } finally {
      await pool.end();
    }
  });
});

/**
 * F-RL-1b, through a real socket. A client that sends its request and then
 * resets the connection (TCP RST) reaches the handler with the socket already
 * destroyed, so `req.socket.remoteAddress` is `undefined`. Before the fix the
 * adapter read the address only after the body, and the limiter then fell back
 * to the client's own `x-forwarded-for`: rotating it gave 40 of 40 requests a
 * fresh budget (measured on 8dc7f5a1; the response is lost, the work is not).
 */
describe("rate limiting through a real socket (F-RL-1b)", () => {
  const sendAll = async (mode: "rst" | "graceful", count: number) => {
    const clock = new FixedClock();
    const core = createCoreApp({ clock, persistence: memoryPersistence(clock), rateLimitPolicy: TIGHT });
    const statuses: number[] = [];
    const handle = core.router.handle.bind(core.router);
    core.router.handle = async (input) => {
      const result = await handle(input);
      statuses.push(result.status);
      return result;
    };
    const server = createServer(core.router.nodeListener());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      for (let i = 0; i < count; i += 1) {
        await new Promise<void>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => {
            socket.write(
              `GET /no-such-route HTTP/1.1\r\nHost: core.local\r\nX-Forwarded-For: 198.51.100.${i}\r\nConnection: close\r\n\r\n`,
            );
            if (mode === "rst") {
              socket.resetAndDestroy();
              resolve();
            }
          });
          socket.on("error", (error) => (mode === "rst" ? undefined : reject(error)));
          if (mode === "graceful") {
            socket.on("data", () => {});
            socket.on("close", () => resolve());
          }
        });
      }
      // Reset requests answer nobody; wait until the router has handled each one.
      for (let waited = 0; statuses.length < count && waited < 5_000; waited += 20) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    return statuses;
  };

  it("refuses past the limit when every request rotates x-forwarded-for and resets the connection", async () => {
    const statuses = await sendAll("rst", 20);
    expect(statuses).toHaveLength(20);
    // TIGHT allows 2 unmatched requests per window for one subject.
    expect(statuses.filter((status) => status !== 429)).toHaveLength(TIGHT.limits.unmatched);
  });

  it("refuses past the limit for the same rotation on a normally closed connection", async () => {
    const statuses = await sendAll("graceful", 20);
    expect(statuses).toHaveLength(20);
    expect(statuses.filter((status) => status !== 429)).toHaveLength(TIGHT.limits.unmatched);
  });
});
