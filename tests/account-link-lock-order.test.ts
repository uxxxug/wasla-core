/**
 * One lock order for every account-link path (review on #153, 2026-12-16).
 *
 * `lockAccountLinkKeys` sorts the keys it is given, so a path that takes all
 * its keys in one call takes them in the order every other such path takes:
 * `account:` < `channel:`. The test records the keys each transaction locks
 * and checks that no path ever locks a key that sorts before one it already
 * holds.
 *
 * The `legacy:` key and the MOVE legacy erase path it served are gone (owner
 * decision §6.2, 2026-12-19): no path locks one any more, which is asserted
 * below.
 *
 * Runs on the memory backend always and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { TransactionScope } from "../src/platform/persistence/transaction.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-16T09:00:00.000Z");
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity_public_handle, identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;
const TG = "700009876";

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
    body: { channel_type: "telegram", external_id: TG },
    headers: {},
  });

describe.each(backends)("one lock order for every account-link path (%s)", (_name, make) => {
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
      expect(held.size).toBeGreaterThan(0);
      expect([...held.values()].flat().filter((k) => k.startsWith("legacy:"))).toEqual([]);
      expect(crossings).toEqual([]);
    } finally {
      repo.lockAccountLinkKeys = original;
    }
  });
});
