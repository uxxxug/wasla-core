/**
 * The legacy-identity bridge is gone (owner decision §6.2, 2026-12-19).
 *
 * WASLA starts with a new independent identity. Before the decision CORE
 * carried MOVE's key on `identity.legacy_id` (with `identity.source_system`),
 * accepted both on `POST /v1/identities`, linked MOVE's people through the
 * inbound `move.identity.linked` event (answering `core.identity.linked`),
 * found them again through `identity_legacy_idx`, and let MOVE erase by that
 * key through `POST /v1/legacy-identities/erase`. Every case below is a way the
 * bridge could come back unnoticed:
 *
 *   - an HTTP caller still naming a legacy key, and CORE quietly storing it;
 *   - the inbound event still linking a person;
 *   - the erase route still answering;
 *   - a write path still putting something other than the retired constants
 *     into the columns, or a read still returning them.
 *
 * The second block pins how same-channel resolution behaves TODAY. That is an
 * open owner decision (docs/adr/0027-account-links.md, note of 2026-12-19): it
 * is left unchanged on purpose, and this test exists so any change to it is a
 * deliberate one that has to edit this file.
 *
 * Runs on the memory backend always and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { makeEvent } from "../src/platform/eventing/envelope.js";
import { normalize, normalizableEventTypes } from "../src/platform/eventing/normalize.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-19T09:00:00.000Z");
const VERIFIED = "2026-12-19T08:59:00.000Z";
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity_public_handle, identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;

type Pool = import("pg").Pool;
let pool: Pool | undefined;

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

interface World {
  core: CoreApp;
  store: Persistence;
  /** The retired columns as stored, per identity; undefined on memory. */
  stored(identityId: string): Promise<{ source_system: string; legacy_id: string | null } | undefined>;
}

const backends: Array<[string, () => Promise<World>]> = [
  [
    "memory",
    async () => {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store, stored: async () => undefined };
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
      return {
        core: createCoreApp({ clock, persistence: store, rateLimit: false }),
        store,
        async stored(identityId) {
          const { rows } = await pool!.query<{ source_system: string; legacy_id: string | null }>(
            "select source_system, legacy_id from identity where identity_id = $1",
            [identityId],
          );
          return rows[0];
        },
      };
    },
  ]);
}

async function serviceToken(core: CoreApp, serviceName: string): Promise<string> {
  const org = await core.organization.create({ name: serviceName, country_code: "SA", correlation_id: "c" });
  const registered = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: `${serviceName}-credential`,
    display_name: serviceName,
    service_name: serviceName,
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

const register = (core: CoreApp, body: Record<string, unknown>) =>
  core.router.handle({ method: "POST", url: "/v1/identities", body, headers: {} });

const link = (core: CoreApp, token: string, account_id: string, channel_type: string, external_id: string) =>
  core.router.handle({
    method: "POST",
    url: "/v1/account-links",
    body: { account_id, channel_type, external_id, verified_at: VERIFIED },
    headers: { authorization: `Bearer ${token}` },
  });

const idOf = (response: { body: unknown }) => (response.body as { identity_id: string }).identity_id;

describe.each(backends)("the legacy-identity bridge is removed (%s)", (_name, make) => {
  it("refuses legacy_id and source_system on POST /v1/identities, and stores nothing", async () => {
    const { core } = await make();
    for (const extra of [{ legacy_id: "move-user-1" }, { source_system: "wasla-move" }, { source_system: "wasla-move", legacy_id: "move-user-1" }]) {
      const refused = await register(core, { channel_type: "telegram", external_id: "710000001", ...extra });
      expect(refused.status, JSON.stringify(extra)).toBe(400);
    }
    // The channel is still unknown: the refused calls created no one.
    const first = await register(core, { channel_type: "telegram", external_id: "710000001" });
    expect(first.status).toBe(201);
  });

  it("no longer serves POST /v1/legacy-identities/erase", async () => {
    const { core } = await make();
    const token = await serviceToken(core, "wasla-move");
    const answer = await core.router.handle({
      method: "POST",
      url: "/v1/legacy-identities/erase",
      body: { legacy_id: "move-user-1", reason: "the person was erased in Move Pro" },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(answer.status).toBe(404);
  });

  it("does not accept move.identity.linked at its edge, and the bus links no one", async () => {
    const { core, store } = await make();
    expect(normalizableEventTypes()).not.toContain("move.identity.linked");
    const event = makeEvent({
      event_type: "move.identity.linked",
      version: 1,
      producer: "wasla-move",
      occurred_at: START,
      correlation_id: "corr-legacy",
      entity_type: "identity",
      entity_id: "move-user-4711",
      payload: {
        legacy_id: "move-user-4711",
        channel_type: "telegram",
        external_id: "812345678",
        display_name: null,
        wasla_code: null,
        linked_at: START.toISOString(),
      },
    });
    const result = normalize(event, START.toISOString());
    expect(result.ok).toBe(false);
    await core.bus.publish(event);
    expect(await store.identity.findLink("telegram", "812345678")).toBeUndefined();
    expect(await store.identity.listIdentities()).toEqual([]);
    const outbox = await store.outbox.all();
    expect(outbox.map((record) => record.event.event_type)).not.toContain("core.identity.linked");
  });

  it("writes only the retired constants, and no read returns the legacy columns", async () => {
    const { core, stored } = await make();
    const registered = await register(core, { channel_type: "telegram", external_id: "710000002" });
    const market = await serviceToken(core, "wasla-market");
    const linked = await link(core, market, "market-acc-1", "phone", "+966500007777");
    expect(linked.status).toBe(201);
    for (const identityId of [idOf(registered), idOf(linked)]) {
      const read = await core.router.handle({
        method: "GET",
        url: `/v1/identities/${identityId}`,
        headers: { authorization: `Bearer ${market}` },
      });
      expect(read.status).toBe(200);
      expect(read.body).not.toHaveProperty("legacy_id");
      expect(read.body).not.toHaveProperty("source_system");
      const row = await stored(identityId);
      if (_name === "postgres") expect(row).toEqual({ source_system: "wasla-core", legacy_id: null });
    }
    expect(registered.body).not.toHaveProperty("legacy_id");
    expect(registered.body).not.toHaveProperty("source_system");
  });

  it("an update keeps a historical legacy value as it was and never surfaces it", async () => {
    if (_name !== "postgres") return;
    const { core, store, stored } = await make();
    const registered = await register(core, { channel_type: "telegram", external_id: "710000003" });
    const identityId = idOf(registered);
    await pool!.query(`update identity set source_system = 'wasla-move', legacy_id = 'move-user-history' where identity_id = $1`, [
      identityId,
    ]);
    const before = await store.identity.getIdentity(identityId);
    expect(before).toBeDefined();
    expect(before).not.toHaveProperty("legacy_id");
    // A real update path: re-registering the same channel with a display name.
    await register(core, { channel_type: "telegram", external_id: "710000003", display_name: "Renamed" });
    expect(await stored(identityId)).toEqual({ source_system: "wasla-move", legacy_id: "move-user-history" });
  });
});

/**
 * Pins today's same-channel resolution. Open owner decision — see the
 * 2026-12-19 note in docs/adr/0027-account-links.md. If one of these starts
 * failing, the change to cross-product resolution must be an owner decision,
 * not a side effect.
 */
describe.each(backends)("same-channel resolution as it is today (%s) — open owner decision", (_name, make) => {
  it("registerIdentity resolves the same (channel_type, external_id) to the same identity, whoever calls", async () => {
    const { core } = await make();
    const first = await register(core, { channel_type: "telegram", external_id: "720000001" });
    const second = await register(core, { channel_type: "telegram", external_id: "720000001", display_name: "Second caller" });
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(idOf(second)).toBe(idOf(first));
  });

  it("two products linking accounts on the same verified channel resolve to the same identity", async () => {
    const { core } = await make();
    const market = await serviceToken(core, "wasla-market");
    const trust = await serviceToken(core, "wasla-trust");
    const fromMarket = await link(core, market, "market-acc-1", "phone", "+966500008888");
    const fromTrust = await link(core, trust, "trust-acc-1", "phone", "+966500008888");
    expect(fromMarket.status).toBe(201);
    expect(fromTrust.status).toBe(201);
    expect((fromMarket.body as { identity_created: boolean }).identity_created).toBe(true);
    expect((fromTrust.body as { identity_created: boolean }).identity_created).toBe(false);
    expect(idOf(fromTrust)).toBe(idOf(fromMarket));
  });

  it("an account link on a channel registered directly joins the registered identity", async () => {
    const { core } = await make();
    const registered = await register(core, { channel_type: "telegram", external_id: "720000002" });
    const market = await serviceToken(core, "wasla-market");
    const linked = await link(core, market, "market-acc-2", "telegram", "720000002");
    expect(linked.status).toBe(201);
    expect(idOf(linked)).toBe(idOf(registered));
  });

  it("does not resolve by display name: same name, different channel, different identity", async () => {
    const { core } = await make();
    const a = await register(core, { channel_type: "telegram", external_id: "720000003", display_name: "سالم" });
    const b = await register(core, { channel_type: "telegram", external_id: "720000004", display_name: "سالم" });
    expect(idOf(a)).not.toBe(idOf(b));
  });
});
