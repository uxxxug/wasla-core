/**
 * `POST /v1/identities` and `legacy_id` (review on Core #151, 2026-12-16).
 *
 * Two defects the review named, each written here as a test before the fix:
 *
 *   1. A channel account that already answers to one legacy key, asked again
 *      with a different legacy key, was answered `200` with the existing
 *      identity. The `move.identity.linked` path refuses exactly this
 *      (`service.ts`, "identity is already linked to a different MOVE
 *      legacy_id"), because answering two legacy users with one identity is the
 *      silent merge the owner ruled out (no automatic account merging, B-2).
 *
 *   2. Two different channel accounts carrying one `(source_system, legacy_id)`
 *      hit `identity_legacy_idx` on the second insert and answered `500`,
 *      sequentially as well as in a race. The answer is a refusal (`409`) that
 *      writes nothing, not an internal error.
 *
 *   3. (Review on #152, 6045078) Legacy keys are scoped per `source_system`.
 *      A channel whose identity answers to MOVE's key, asked by MARKET with
 *      MARKET's own key, is the same person using two products, not two users
 *      becoming one: `200`, and the identity does not adopt MARKET's key
 *      (adopting a key is a link, made by `move.identity.linked` or an explicit
 *      account link). Refused only inside one product's scope: the same system
 *      with a different key, or a key the caller's system already gave another
 *      identity.
 *
 * Runs on the memory backend always and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-16T09:00:00.000Z");
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity_public_handle, identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;

type Pool = import("pg").Pool;
let pool: Pool | undefined;

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

const field = (response: { body?: unknown }, name: string) =>
  JSON.stringify(response.body).match(new RegExp(`"${name}":"([^"]+)"`))?.[1];

function contact(core: CoreApp) {
  return (externalId: string, legacyId: string | null, sourceSystem = "wasla-move") =>
    core.router.handle({
      method: "POST",
      url: "/v1/identities",
      body: { channel_type: "telegram", external_id: externalId, source_system: sourceSystem, legacy_id: legacyId },
      headers: {},
    });
}

interface World {
  core: CoreApp;
  store: Persistence;
  identities: () => Promise<number>;
}

/** Everything a refused or resolved request must not add to: identities, audit entries, events. */
async function footprint(w: World): Promise<[number, number, number]> {
  return [await w.identities(), (await w.store.audit.entries()).length, (await w.store.outbox.all()).length];
}

const backends: Array<[string, () => Promise<World>]> = [
  [
    "memory",
    async () => {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      const core = createCoreApp({ clock, persistence: store, rateLimit: false });
      const identities = async () => (store as unknown as { identity: { identities: Map<string, unknown> } }).identity.identities.size;
      return { core, store, identities };
    },
  ],
];
if (url) {
  backends.push([
    "postgres",
    async () => {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 10 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      const core = createCoreApp({ clock, persistence: store, rateLimit: false });
      const identities = async () => (await pool!.query("select count(*)::int as n from identity")).rows[0].n as number;
      return { core, store, identities };
    },
  ]);
}

describe.each(backends)("POST /v1/identities and legacy_id (%s)", (_name, make) => {
  let core: CoreApp;
  let identities: () => Promise<number>;
  let post: ReturnType<typeof contact>;
  let world: World;

  beforeEach(async () => {
    world = await make();
    ({ core, identities } = world);
    post = contact(core);
  });

  it("the same channel with the same legacy_id is an idempotent 200", async () => {
    const first = await post("tg-1", "L-1");
    expect(first.status).toBe(201);
    const again = await post("tg-1", "L-1");
    expect(again.status).toBe(200);
    expect(field(again, "identity_id")).toBe(field(first, "identity_id"));
  });

  it("a channel that answers to one legacy_id, asked with another, is a 409 that writes nothing", async () => {
    const first = await post("tg-1", "L-1");
    expect(first.status).toBe(201);
    const before = await identities();
    const other = await post("tg-1", "L-2");
    expect(other.status, JSON.stringify(other.body)).toBe(409);
    expect(JSON.stringify(other.body)).toContain(field(first, "identity_id")!);
    expect(JSON.stringify(other.body)).not.toContain("L-1");
    expect(await identities()).toBe(before);
  });

  it("a second channel carrying a legacy_id another identity owns is a 409, not a 500", async () => {
    expect((await post("tg-1", "L-1")).status).toBe(201);
    const before = await identities();
    const second = await post("tg-2", "L-1");
    expect(second.status, JSON.stringify(second.body)).toBe(409);
    expect(await identities()).toBe(before);
  });

  it("eight different channels racing one legacy_id: one 201, seven 409, one identity", async () => {
    for (let i = 0; i < 10; i += 1) {
      const before = await identities();
      const answers = await Promise.all(Array.from({ length: 8 }, (_, n) => post(`tg-race-${i}-${n}`, `L-race-${i}`)));
      expect(answers.map((r) => r.status).sort(), JSON.stringify(answers.map((r) => r.body))).toEqual([
        201, 409, 409, 409, 409, 409, 409, 409,
      ]);
      expect(await identities()).toBe(before + 1);
    }
  });

  it("legacy keys of different source systems do not collide", async () => {
    expect((await post("tg-1", "L-1", "wasla-move")).status).toBe(201);
    expect((await post("tg-2", "L-1", "wasla-market")).status).toBe(201);
  });

  // ── legacy keys are scoped per product (review on #152) ──

  it("MOVE then MARKET with MARKET's own key: 200, the same identity, nothing written", async () => {
    const move = await post("tg-1", "M-1", "wasla-move");
    expect(move.status).toBe(201);
    const before = await footprint(world);
    const market = await post("tg-1", "K-1", "wasla-market");
    expect(market.status, JSON.stringify(market.body)).toBe(200);
    expect(field(market, "identity_id")).toBe(field(move, "identity_id"));
    // The identity keeps MOVE's key and does not adopt MARKET's; the answer echoes neither.
    const stored = await world.store.identity.getIdentity(field(move, "identity_id")!);
    expect([stored?.source_system, stored?.legacy_id]).toEqual(["wasla-move", "M-1"]);
    expect(JSON.stringify(market.body)).not.toContain("M-1");
    expect(await footprint(world)).toEqual(before);
    // MARKET's key is still free: adopting it was not a side effect.
    expect((await post("tg-9", "K-1", "wasla-market")).status).toBe(201);
  });

  it("MARKET then MOVE with MOVE's own key: 200, the same identity", async () => {
    const market = await post("tg-1", "K-1", "wasla-market");
    expect(market.status).toBe(201);
    const move = await post("tg-1", "M-1", "wasla-move");
    expect(move.status, JSON.stringify(move.body)).toBe(200);
    expect(field(move, "identity_id")).toBe(field(market, "identity_id"));
    const stored = await world.store.identity.getIdentity(field(market, "identity_id")!);
    expect([stored?.source_system, stored?.legacy_id]).toEqual(["wasla-market", "K-1"]);
  });

  it("all three products on one channel, each with its own key: one identity", async () => {
    const first = await post("tg-1", "M-1", "wasla-move");
    expect(first.status).toBe(201);
    for (const [key, system] of [["K-1", "wasla-market"], ["T-1", "wasla-trust"]] as const) {
      const answer = await post("tg-1", key, system);
      expect(answer.status, `${system}: ${JSON.stringify(answer.body)}`).toBe(200);
      expect(field(answer, "identity_id")).toBe(field(first, "identity_id"));
    }
    expect(await identities()).toBe(1);
  });

  it("the same product with a different key is still a 409 (a real conflict in its own scope)", async () => {
    expect((await post("tg-1", "M-1", "wasla-move")).status).toBe(201);
    expect((await post("tg-1", "K-1", "wasla-market")).status).toBe(200);
    const before = await footprint(world);
    const again = await post("tg-1", "M-2", "wasla-move");
    expect(again.status, JSON.stringify(again.body)).toBe(409);
    expect(await footprint(world)).toEqual(before);
  });

  it("another product's channel, with a key the caller already gave another identity: 409, nothing written", async () => {
    const marketUser = await post("tg-2", "K-1", "wasla-market");
    expect(marketUser.status).toBe(201);
    const moveUser = await post("tg-1", "M-1", "wasla-move");
    expect(moveUser.status).toBe(201);
    const before = await footprint(world);
    // MARKET says K-1 is the person on tg-1; tg-1 resolves to MOVE's identity,
    // but K-1 is already MARKET's other identity. Answering 200 would tell
    // MARKET two of its users are one person.
    const answer = await post("tg-1", "K-1", "wasla-market");
    expect(answer.status, JSON.stringify(answer.body)).toBe(409);
    expect(JSON.stringify(answer.body)).not.toContain(field(marketUser, "identity_id")!);
    expect(await footprint(world)).toEqual(before);
  });

  it("the caller's key owned by another identity is refused even when this identity has no key", async () => {
    const plain = await post("tg-1", null, "wasla-market");
    expect(plain.status).toBe(201);
    expect((await post("tg-2", "K-1", "wasla-market")).status).toBe(201);
    const before = await footprint(world);
    const answer = await post("tg-1", "K-1", "wasla-market");
    expect(answer.status, JSON.stringify(answer.body)).toBe(409);
    expect(await footprint(world)).toEqual(before);
  });

  it("eight MARKET requests racing on a MOVE channel with MARKET's key: eight 200s, one identity", async () => {
    for (let i = 0; i < 5; i += 1) {
      const move = await post(`tg-x-${i}`, `M-x-${i}`, "wasla-move");
      expect(move.status).toBe(201);
      const before = await footprint(world);
      const answers = await Promise.all(Array.from({ length: 8 }, () => post(`tg-x-${i}`, `K-x-${i}`, "wasla-market")));
      expect(answers.map((r) => r.status), JSON.stringify(answers.map((r) => r.body))).toEqual(Array(8).fill(200));
      expect(new Set(answers.map((r) => field(r, "identity_id")))).toEqual(new Set([field(move, "identity_id")]));
      expect(await footprint(world)).toEqual(before);
    }
  });
});
