/**
 * One lock order for every account-link path (review on #153, 2026-12-16).
 *
 * `lockAccountLinkKeys` sorts the keys it is given, so a path that takes all
 * its keys in one call takes them in the order every other such path takes:
 * `account:` < `channel:` < `legacy:`. `registerIdentity` (#152) locks
 * `[channel:C, legacy:L]` in one call. `eraseLegacyIdentity` used to take
 * `legacy:L` alone and then `channel:C` in a second call: the reverse order.
 * When the two ran on the same person at the same time, each held the key the
 * other waited for (PostgreSQL: 40P01, answered 500; memory: a hang).
 *
 * The rival below is exactly #152's call, run in its own transaction and
 * started the moment the erasure has taken its first lock. Before the fix this
 * test timed out on memory; after it, both finish. The second test records the
 * keys each transaction locks and checks that no path ever locks a key that
 * sorts before one it already holds.
 *
 * Runs on the memory backend always and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { withTransaction } from "../src/platform/eventing/unit-of-work.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { TransactionScope } from "../src/platform/persistence/transaction.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-16T09:00:00.000Z");
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity_public_handle, identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;
const TG = "700009876";
const LEGACY = "move-lock-order-1";

type Pool = import("pg").Pool;
let pool: Pool | undefined;

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

const backends: Array<[string, () => Promise<{ core: CoreApp; store: Persistence }>]> = [
  [
    "memory",
    async () => {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
  ],
];
if (url) {
  backends.push([
    "postgres",
    async () => {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 8 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
  ]);
}

async function moveToken(core: CoreApp): Promise<string> {
  const org = await core.organization.create({ name: "wasla-move", country_code: "SA", correlation_id: "c" });
  const registered = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: "wasla-move-credential",
    display_name: "wasla-move",
    service_name: "wasla-move",
    correlation_id: "c",
  });
  await core.identity.grantMembership({
    principal_id: registered.principal.principal_id,
    organization_id: org.organization_id,
    roles: ["service"],
    correlation_id: "c",
  });
  const { token } = await core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: "c",
  });
  return token;
}

const registerMove = (core: CoreApp) =>
  core.router.handle({
    method: "POST",
    url: "/v1/identities",
    body: { channel_type: "telegram", external_id: TG, source_system: "wasla-move", legacy_id: LEGACY },
    headers: {},
  });

const eraseLegacy = (core: CoreApp, token: string) =>
  core.router.handle({
    method: "POST",
    url: "/v1/legacy-identities/erase",
    body: { legacy_id: LEGACY, reason: "the person was erased in Move Pro" },
    headers: { authorization: `Bearer ${token}` },
  });

const DEADLOCK = Symbol("deadlock");
const within = <T>(ms: number, p: Promise<T>) =>
  Promise.race([p, new Promise<typeof DEADLOCK>((resolve) => setTimeout(() => resolve(DEADLOCK), ms))]);

describe.each(backends)("one lock order for every account-link path (%s)", (_name, make) => {
  it("MOVE's legacy erasure and #152's [channel, legacy] lock on one person both finish", async () => {
    const { core, store } = await make();
    const token = await moveToken(core);
    expect((await registerMove(core)).status).toBe(201);

    const repo = store.identity;
    const original = repo.lockAccountLinkKeys.bind(repo);
    let signalHeld!: () => void;
    const erasureHolds = new Promise<void>((resolve) => (signalHeld = resolve));
    let releaseErasure!: () => void;
    const goOn = new Promise<void>((resolve) => (releaseErasure = resolve));
    let paused = false;
    repo.lockAccountLinkKeys = async (scope: TransactionScope, keys: readonly string[]) => {
      await original(scope, keys);
      if (paused || !keys.some((k) => k.startsWith("legacy:"))) return;
      paused = true;
      // The erasure holds its first lock set; the test starts the rival now.
      signalHeld();
      await goOn;
    };
    let rivalLocked = false;
    try {
      const erasing = eraseLegacy(core, token);
      expect(await within(5000, erasureHolds)).not.toBe(DEADLOCK);
      // The rival locks the same person's keys the way registerIdentity (#152)
      // does: one call, [channel, legacy]. Started outside the erasure's
      // transaction, as a concurrent request would be.
      const rival = withTransaction({ boundary: store.boundary, audit: store.audit }, async (_uow, rivalScope) => {
        await original(rivalScope, [`channel:telegram:${TG}`, `legacy:wasla-move:${LEGACY}`]);
        rivalLocked = true;
      });
      // Give the rival time to take every key it can before the erasure goes on.
      await new Promise((resolve) => setTimeout(resolve, 100));
      releaseErasure();
      const erased = await within(5000, erasing);
      expect(erased).not.toBe(DEADLOCK);
      expect(erased).toMatchObject({ status: 200, body: { legacy_released: true, erasure_complete: true } });
      expect(await within(5000, rival)).not.toBe(DEADLOCK);
      expect(rivalLocked).toBe(true);
    } finally {
      releaseErasure();
      repo.lockAccountLinkKeys = original;
    }
  });

  it("no path locks a key that sorts before one its transaction already holds", async () => {
    const { core, store } = await make();
    const token = await moveToken(core);
    const repo = store.identity;
    const original = repo.lockAccountLinkKeys.bind(repo);
    const held = new Map<TransactionScope, string[]>();
    const crossings: string[] = [];
    repo.lockAccountLinkKeys = async (scope: TransactionScope, keys: readonly string[]) => {
      const sorted = [...new Set(keys)].sort();
      const before = held.get(scope) ?? [];
      const highest = before[before.length - 1];
      if (highest !== undefined && sorted[0] !== undefined && sorted[0] <= highest) {
        crossings.push(`${sorted[0].split(":")[0]}: after ${highest.split(":")[0]}:`);
      }
      held.set(scope, [...before, ...sorted]);
      await original(scope, keys);
    };
    try {
      const headers = { authorization: `Bearer ${token}` };
      expect((await registerMove(core)).status).toBe(201);
      const link = await core.router.handle({
        method: "POST",
        url: "/v1/account-links",
        body: { account_id: "move-acc-1", channel_type: "telegram", external_id: TG, verified_at: "2026-12-16T08:59:00.000Z" },
        headers,
      });
      expect([200, 201]).toContain(link.status);
      const unlink = await core.router.handle({
        method: "POST",
        url: "/v1/account-links/unlink",
        body: { account_id: "move-acc-1", reason: "the person left the product" },
        headers,
      });
      expect(unlink.status).toBe(200);
      const erase = await core.router.handle({
        method: "POST",
        url: "/v1/account-links/erase",
        body: { account_id: "move-acc-1", reason: "the person was erased in the product" },
        headers,
      });
      expect(erase.status).toBe(200);
      expect((await eraseLegacy(core, token)).status).toBe(200);
      expect(held.size).toBeGreaterThan(0);
      expect(crossings).toEqual([]);
    } finally {
      repo.lockAccountLinkKeys = original;
    }
  });

  it("re-reads under the lock: a channel the unlocked read missed means start over, and 503 if it never settles", async () => {
    const { core, store } = await make();
    const token = await moveToken(core);
    expect((await registerMove(core)).status).toBe(201);
    const repo = store.identity;
    const original = repo.listLinksForIdentity.bind(repo);
    // The unlocked read (no scope) sees no channel, as if the link were created
    // just after it; the read under the lock sees the real one.
    let staleReads = 0;
    let staleLimit = 1;
    repo.listLinksForIdentity = async (identityId: string, scope?: TransactionScope) => {
      if (scope === undefined && staleReads < staleLimit) {
        staleReads += 1;
        return [];
      }
      return original(identityId, scope);
    };
    try {
      staleLimit = 3;
      const refused = await eraseLegacy(core, token);
      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ code: "unavailable", retryable: true });
      expect(staleReads).toBe(3);
      // Nothing was written: MOVE's key still resolves the identity.
      expect(await repo.findIdentityByLegacyId("wasla-move", LEGACY)).toBeDefined();

      staleReads = 0;
      staleLimit = 1;
      const erased = await eraseLegacy(core, token);
      expect(erased).toMatchObject({ status: 200, body: { legacy_released: true, erasure_complete: true } });
      expect(staleReads).toBe(1);
      expect(await repo.findIdentityByLegacyId("wasla-move", LEGACY)).toBeUndefined();
    } finally {
      repo.listLinksForIdentity = original;
    }
  });
});
