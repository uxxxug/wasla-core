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

const backends: Array<[string, () => Promise<{ core: CoreApp; store: Persistence; identities: () => Promise<number> }>]> = [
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

  beforeEach(async () => {
    ({ core, identities } = await make());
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
});
