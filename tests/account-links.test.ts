/**
 * The cross-product account-link layer (ADR 0027), on both backends.
 *
 * Owner decision 2026-12-12: MOVE PRO, MARKET and TRUST keep their own
 * identities; CORE links them and never merges them. These tests hold the
 * layer to the three rules ADR 0027 states:
 *
 *   1. The product is the credential: `system` is never read from the body,
 *      and one product cannot read or end another's links.
 *   2. A link rests only on an exact, product-verified channel identifier.
 *   3. Nothing is merged: a disagreement is a 409 naming the existing link,
 *      and is resolved only by an explicit, audited unlink.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { anonymousCredential } from "./support/credential.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-12T09:00:00.000Z");
const VERIFIED = "2026-12-12T08:59:00.000Z";

const TABLES = `account_link, membership, session, principal, identity_link, identity, organization,
  outbox, inbox, inbound_event, audit_entry, idempotency_key`;

interface Backend {
  readonly name: string;
  readonly enabled: boolean;
  make(): Promise<{ core: CoreApp; store: Persistence; clock: FixedClock }>;
  close(): Promise<void>;
}

let pool: import("pg").Pool | undefined;

const backends: Backend[] = [
  {
    name: "memory",
    enabled: true,
    async make() {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store, clock };
    },
    async close() {},
  },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make() {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 8 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store, clock };
    },
    async close() {
      await pool?.end();
      pool = undefined;
    },
  },
];

/** A product's service credential, minted the way bootstrap:credential does. */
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

function client(core: CoreApp, token: string) {
  const headers = { authorization: `Bearer ${token}` };
  return {
    link: (body: Record<string, unknown>) =>
      core.router.handle({ method: "POST", url: "/v1/account-links", body, headers }),
    get: (accountId: string) =>
      core.router.handle({ method: "GET", url: `/v1/account-links/${encodeURIComponent(accountId)}`, headers }),
    unlink: (accountId: string, reason = "account closed by its owner") =>
      core.router.handle({
        method: "POST",
        url: "/v1/account-links/unlink",
        body: { account_id: accountId, reason },
        headers,
      }),
  };
}

function linkBody(accountId: string, externalId: string, overrides: Record<string, unknown> = {}) {
  return { account_id: accountId, channel_type: "telegram", external_id: externalId, verified_at: VERIFIED, ...overrides };
}

const body = (response: { body?: unknown }) => response.body as Record<string, unknown>;

afterAll(async () => {
  for (const backend of backends) await backend.close();
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`account links (${backend.name})`, () => {
    let core: CoreApp;
    let store: Persistence;
    let clock: FixedClock;
    let market: ReturnType<typeof client>;
    let move: ReturnType<typeof client>;

    beforeEach(async () => {
      ({ core, store, clock } = await backend.make());
      market = client(core, await serviceToken(core, "wasla-market"));
      move = client(core, await serviceToken(core, "wasla-move"));
    });

    it("links a product account on a verified channel, once, and a repeat is the same link", async () => {
      const first = await market.link(linkBody("mkt-user-1", "tg-1001"));
      expect(first.status).toBe(201);
      expect(body(first)).toMatchObject({
        system: "wasla-market",
        account_id: "mkt-user-1",
        basis_channel_type: "telegram",
        status: "active",
        created: true,
        identity_created: true,
      });
      expect(body(first)).not.toHaveProperty("basis_external_id");

      const again = await market.link(linkBody("mkt-user-1", "tg-1001"));
      expect(again.status).toBe(200);
      expect(body(again)).toMatchObject({
        account_link_id: body(first)["account_link_id"],
        identity_id: body(first)["identity_id"],
        created: false,
      });
      const identityId = body(first)["identity_id"] as string;
      expect(await store.identity.listAccountLinksForIdentity(identityId)).toHaveLength(1);

      const read = await market.get("mkt-user-1");
      expect(read.status).toBe(200);
      expect(body(read)["identity_id"]).toBe(identityId);
    });

    it("joins two products' accounts on the same verified channel to one CORE identity", async () => {
      const inMarket = await market.link(linkBody("mkt-user-1", "tg-2002"));
      const inMove = await move.link(linkBody("drv-9", "tg-2002"));
      expect(inMove.status).toBe(201);
      expect(body(inMove)).toMatchObject({ system: "wasla-move", identity_created: false });
      expect(body(inMove)["identity_id"]).toBe(body(inMarket)["identity_id"]);
      // Each product still has its own account; nothing was merged into one.
      const all = await store.identity.listAccountLinksForIdentity(body(inMarket)["identity_id"] as string);
      expect(all.map((l) => `${l.system}:${l.account_id}`).sort()).toEqual([
        "wasla-market:mkt-user-1",
        "wasla-move:drv-9",
      ]);
    });

    it("refuses to merge: a second account of the same person in the same product is a 409", async () => {
      const first = await market.link(linkBody("mkt-user-1", "tg-3003"));
      const second = await market.link(linkBody("mkt-user-2", "tg-3003"));
      expect(second.status).toBe(409);
      expect(JSON.stringify(second.body)).toContain(body(first)["account_link_id"] as string);
      expect((await market.get("mkt-user-2")).status).toBe(404);
    });

    it("refuses to merge: an account already linked to someone else is a 409, not a relink", async () => {
      await market.link(linkBody("mkt-user-1", "tg-4004"));
      const other = await market.link(linkBody("mkt-user-1", "tg-4005"));
      expect(other.status).toBe(409);
      // The identity behind tg-4005 was never created: a refused link writes nothing.
      expect(await store.identity.findLink("telegram", "tg-4005")).toBeUndefined();
    });

    it("never matches on similar data: a different channel or identifier is a different person", async () => {
      const byTelegram = await market.link(linkBody("mkt-user-1", "966500000001"));
      const byPhone = await move.link(linkBody("drv-1", "966500000001", { channel_type: "phone" }));
      expect(byPhone.status).toBe(201);
      expect(body(byPhone)["identity_id"]).not.toBe(body(byTelegram)["identity_id"]);
      const padded = await move.link(linkBody("drv-2", " 966500000001", { channel_type: "telegram" }));
      expect(padded.status).toBe(400);
    });

    it("takes the product from the credential: a body naming a system is refused", async () => {
      const spoof = await market.link({ ...linkBody("drv-9", "tg-5005"), system: "wasla-move" });
      expect(spoof.status).toBe(400);
      await move.link(linkBody("drv-9", "tg-5005"));
      // MARKET asking for MOVE PRO's account id reads MARKET's own namespace.
      expect((await market.get("drv-9")).status).toBe(404);
      expect((await market.unlink("drv-9")).status).toBe(404);
      expect((await move.get("drv-9")).status).toBe(200);
    });

    it("refuses a person's credential and a service CORE does not link for", async () => {
      const person = client(core, await anonymousCredential(core));
      expect((await person.link(linkBody("x", "tg-6006"))).status).toBe(403);
      const tools = client(core, await serviceToken(core, "wasla-tools"));
      expect((await tools.link(linkBody("x", "tg-6006"))).status).toBe(403);
      expect((await tools.get("x")).status).toBe(403);
      const anonymous = await core.router.handle({ method: "POST", url: "/v1/account-links", body: linkBody("x", "y") });
      expect(anonymous.status).toBe(401);
    });

    it("accepts only verifiable channels and a verification that already happened", async () => {
      for (const channel_type of ["web", "partner_api", "carrier_pigeon"]) {
        expect((await market.link(linkBody("mkt-1", "id-1", { channel_type }))).status).toBe(400);
      }
      expect((await market.link(linkBody("mkt-1", "id-1", { verified_at: "yesterday" }))).status).toBe(400);
      expect(
        (await market.link(linkBody("mkt-1", "id-1", { verified_at: "2026-12-12T10:00:00.000Z" }))).status,
      ).toBe(400);
      expect((await market.link(linkBody("", "id-1"))).status).toBe(400);
      expect((await market.link(linkBody("mkt-1", "id-1"))).status).toBe(201);
    });

    it("unlinks once with a reason, keeps the history, and audits both acts", async () => {
      const first = await market.link(linkBody("mkt-user-1", "tg-7007"));
      expect((await market.unlink("mkt-user-1", "   ")).status).toBe(400);
      // The audit trail orders by time; an unlink happens after its link.
      clock.advance(60_000);
      const ended = await market.unlink("mkt-user-1");
      expect(ended.status).toBe(200);
      expect(body(ended)).toMatchObject({ status: "unlinked" });
      expect((await market.unlink("mkt-user-1")).status).toBe(404);
      expect((await market.get("mkt-user-1")).status).toBe(404);

      // After the explicit unlink the account may be linked to the right person.
      const relinked = await market.link(linkBody("mkt-user-1", "tg-7008"));
      expect(relinked.status).toBe(201);
      expect(body(relinked)["identity_id"]).not.toBe(body(first)["identity_id"]);
      const history = await store.identity.listAccountLinksForIdentity(body(first)["identity_id"] as string);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ status: "unlinked" });

      const entries = await core.audit.forEntity("account_link", body(first)["account_link_id"] as string);
      expect(entries.map((e) => e.action)).toEqual(["account.linked", "account.unlinked"]);
      expect(entries[0]!.actor_type).toBe("service");
      expect(JSON.stringify(entries)).not.toContain("tg-7007");
      expect(entries[1]!.metadata).toMatchObject({ reason: "account closed by its owner" });
    });

    it("refuses to rewrite a link: only active -> unlinked, and an unlinked link is final", async () => {
      const made = await market.link(linkBody("mkt-user-1", "tg-8008"));
      const link = (await store.identity.findActiveAccountLink("wasla-market", "mkt-user-1"))!;
      const other = await market.link(linkBody("mkt-user-2", "tg-8009"));
      await expect(
        store.identity.updateAccountLink({ ...link, identity_id: body(other)["identity_id"] as string }, {} as never),
      ).rejects.toThrow(/only active -> unlinked/);
      await market.unlink("mkt-user-1");
      await expect(
        store.identity.updateAccountLink({ ...link, status: "unlinked", unlinked_at: VERIFIED }, {} as never),
      ).rejects.toThrow(/unlinked link is final/);
      expect(body(made)["status"]).toBe("active");
    });

    it.skipIf(backend.name !== "postgres")("never deletes a link", async () => {
      const made = await market.link(linkBody("mkt-user-1", "tg-9009"));
      await expect(
        pool!.query("delete from account_link where account_link_id = $1", [body(made)["account_link_id"]]),
      ).rejects.toThrow(/never deleted/);
    });

    it.skipIf(backend.name !== "postgres")("settles two racing links of one account to one row", async () => {
      const results = await Promise.all([
        market.link(linkBody("mkt-race", "tg-race")),
        market.link(linkBody("mkt-race", "tg-race")),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
      expect(body(results[0]!)["account_link_id"]).toBe(body(results[1]!)["account_link_id"]);
      const rows = await pool!.query("select count(*)::int as n from account_link where account_id = 'mkt-race'");
      expect(rows.rows[0].n).toBe(1);
    });
  });
}
