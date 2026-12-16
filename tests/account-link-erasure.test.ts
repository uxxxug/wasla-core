/**
 * Erasing the contact basis Core keeps for a product account (ADR 0035).
 *
 * Owner priority after the review of Trust #94 (2026-12-16): when a person is
 * erased in a product, Core still held the raw contact the product sent it —
 * the phone number or e-mail address Trust verified — in three places:
 * `account_link.basis_external_id`, `account_link_review_case.channel_external_id`
 * and, when the link created the identity, `identity_link.external_id`. The
 * only exit Core offered was `/v1/account-links/unlink`, which keeps the row
 * (and its raw basis) as history, and the immutability triggers refused any
 * rewrite of it.
 *
 * These tests were committed failing (the route did not exist), and they
 * judge the outcome the strongest way available: after the erasure, the raw
 * value is searched for in **every** text and jsonb column of the database
 * (and in every row of the reference store), not only in the columns the fix
 * knows about. A new place that starts keeping the raw basis fails here.
 *
 * Runs on the memory backend always and on PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-16T09:00:00.000Z");
const VERIFIED = "2026-12-16T08:59:00.000Z";
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity_public_handle, identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;

type Pool = import("pg").Pool;
let pool: Pool | undefined;

afterAll(async () => {
  await pool?.end();
  pool = undefined;
});

/** Every string anywhere in the reference store, walked rather than guessed. */
function memoryStrings(root: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      out.push(value);
      return;
    }
    if (value === null || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (value instanceof Map) {
      for (const [k, v] of value) {
        walk(k);
        walk(v);
      }
      return;
    }
    if (value instanceof Set || Array.isArray(value)) {
      for (const v of value) walk(v);
      return;
    }
    for (const v of Object.values(value as Record<string, unknown>)) walk(v);
  };
  walk(root);
  return out;
}

interface World {
  core: CoreApp;
  /** Where the raw value still appears: `table.column` on PostgreSQL, a count in memory. */
  find(raw: string): Promise<string[]>;
  /** How many audit entries exist. */
  audits(): Promise<number>;
}

const backends: Array<[string, () => Promise<World>]> = [
  [
    "memory",
    async () => {
      const clock = new FixedClock(START);
      const store: Persistence = memoryPersistence(clock);
      const core = createCoreApp({ clock, persistence: store, rateLimit: false });
      return {
        core,
        audits: async () => (await store.audit.entries()).length,
        async find(raw) {
          const hits = memoryStrings(store).filter((s) => s.includes(raw));
          return hits.length ? [`memory:${hits.length}`] : [];
        },
      };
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
      const core = createCoreApp({ clock, persistence: store, rateLimit: false });
      return {
        core,
        audits: async () => (await store.audit.entries()).length,
        async find(raw) {
          const columns = await pool!.query<{ table_name: string; column_name: string }>(
            `select table_name, column_name from information_schema.columns
             where table_schema = current_schema()
               and data_type in ('text', 'jsonb', 'json', 'character varying', 'ARRAY')
             order by table_name, column_name`,
          );
          const hits: string[] = [];
          for (const { table_name, column_name } of columns.rows) {
            const found = await pool!.query(
              `select 1 from ${JSON.stringify(table_name)} where ${JSON.stringify(column_name)}::text like '%' || $1 || '%' limit 1`,
              [raw],
            );
            if (found.rowCount) hits.push(`${table_name}.${column_name}`);
          }
          return hits;
        },
      };
    },
  ]);
}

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

function product(core: CoreApp, token: string) {
  const headers = { authorization: `Bearer ${token}` };
  return {
    link: (account_id: string, channel_type: string, external_id: string) =>
      core.router.handle({
        method: "POST",
        url: "/v1/account-links",
        body: { account_id, channel_type, external_id, verified_at: VERIFIED },
        headers,
      }),
    erase: (account_id: string, reason = "the person was erased in the product") =>
      core.router.handle({ method: "POST", url: "/v1/account-links/erase", body: { account_id, reason }, headers }),
    get: (account_id: string) =>
      core.router.handle({ method: "GET", url: `/v1/account-links/${encodeURIComponent(account_id)}`, headers }),
  };
}

const PHONE = "+966500004321";
const EMAIL = "erasure.subject@example.test";

describe.each(backends)("erasing a product account's contact basis (%s)", (_name, make) => {
  it("leaves the raw phone nowhere in Core, ends the link, and answers what it did", async () => {
    const { core, find } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    const linked = await trust.link("trust-acc-1", "phone", PHONE);
    expect(linked.status).toBe(201);
    expect(await find(PHONE)).not.toEqual([]);

    const erased = await trust.erase("trust-acc-1");
    expect(erased.status, JSON.stringify(erased.body)).toBe(200);
    expect(erased.body).toMatchObject({
      account_id: "trust-acc-1",
      system: "wasla-trust",
      link_ended: true,
      erased_account_links: 1,
      erased_review_cases: 0,
    });
    expect(await find(PHONE)).toEqual([]);
    // The link is history now, and says so; its basis is no longer readable.
    const after = await trust.get("trust-acc-1");
    expect(after.status).toBe(404);
  });

  it("is idempotent: a repeat answers 200 with nothing left to erase", async () => {
    const { core, find, audits } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    expect((await trust.link("trust-acc-1", "email", EMAIL)).status).toBe(201);
    expect((await trust.erase("trust-acc-1")).status).toBe(200);
    const auditsBefore = await audits();
    const again = await trust.erase("trust-acc-1");
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ link_ended: false, erased_account_links: 0, erased_review_cases: 0 });
    // An account Core never saw is the same answer: erasure is "ensure absent".
    const never = await trust.erase("trust-acc-never");
    expect(never.status).toBe(200);
    expect(never.body).toMatchObject({ link_ended: false, erased_account_links: 0, erased_review_cases: 0 });
    // Neither the repeat nor the unknown account wrote an audit entry.
    expect(await audits()).toBe(auditsBefore);
    expect(await find(EMAIL)).toEqual([]);
  });

  it("erases the raw basis an unlinked history row and an open review case still held", async () => {
    const { core, find } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    expect((await trust.link("trust-acc-1", "phone", PHONE)).status).toBe(201);
    // A second Trust account presenting the same verified phone is a conflict
    // that opens a review case carrying the raw phone.
    const conflicted = await trust.link("trust-acc-2", "phone", PHONE);
    expect(conflicted.status).toBe(409);
    const erasedSecond = await trust.erase("trust-acc-2");
    expect(erasedSecond.body).toMatchObject({ link_ended: false, erased_account_links: 0, erased_review_cases: 1 });
    // The first account's link still holds the phone until it is erased too.
    expect(await find(PHONE)).not.toEqual([]);
    const erasedFirst = await trust.erase("trust-acc-1");
    expect(erasedFirst.body).toMatchObject({ link_ended: true, erased_account_links: 1 });
    expect(await find(PHONE)).toEqual([]);
  });

  it("keeps a channel another product's live link still rests on, and erases it with the last one", async () => {
    const { core, find } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    const market = product(core, await serviceToken(core, "wasla-market"));
    expect((await trust.link("trust-acc-1", "phone", PHONE)).status).toBe(201);
    const marketLink = await market.link("market-acc-1", "phone", PHONE);
    expect(marketLink.status).toBe(201);
    expect((await trust.erase("trust-acc-1")).status).toBe(200);
    // Market's own link is untouched: one product cannot erase another's.
    expect((await market.get("market-acc-1")).status).toBe(200);
    expect(await find(PHONE)).not.toEqual([]);
    expect((await market.erase("market-acc-1")).status).toBe(200);
    expect(await find(PHONE)).toEqual([]);
  });

  it("keeps a Telegram channel MOVE resolves through, and erases only what the product contributed", async () => {
    const { core, find } = await make();
    const market = product(core, await serviceToken(core, "wasla-market"));
    const TG = "700004321";
    const moved = await core.router.handle({
      method: "POST",
      url: "/v1/identities",
      body: { channel_type: "telegram", external_id: TG, source_system: "wasla-move", legacy_id: "move-user-1" },
      headers: {},
    });
    expect(moved.status).toBe(201);
    const linked = await market.link("market-acc-1", "telegram", TG);
    expect(linked.status).toBe(201);
    expect((linked.body as { identity_id: string }).identity_id).toBe((moved.body as { identity_id: string }).identity_id);
    const erased = await market.erase("market-acc-1");
    expect(erased.body).toMatchObject({ link_ended: true, erased_account_links: 1 });
    // MOVE's person still resolves to the same identity through the channel.
    const again = await core.router.handle({
      method: "POST",
      url: "/v1/identities",
      body: { channel_type: "telegram", external_id: TG, source_system: "wasla-move", legacy_id: "move-user-1" },
      headers: {},
    });
    expect(again.status).toBe(200);
    expect((again.body as { identity_id: string }).identity_id).toBe((moved.body as { identity_id: string }).identity_id);
    const left = await find(TG);
    if (_name === "postgres") expect(left).toEqual(["identity_link.external_id"]);
    else expect(left).not.toEqual([]);
  });

  it("does not resurrect: the same phone linked after erasure is a new identity", async () => {
    const { core } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    const first = await trust.link("trust-acc-1", "phone", PHONE);
    expect((await trust.erase("trust-acc-1")).status).toBe(200);
    const again = await trust.link("trust-acc-1", "phone", PHONE);
    expect(again.status).toBe(201);
    expect((again.body as { identity_created: boolean }).identity_created).toBe(true);
    expect((again.body as { identity_id: string }).identity_id).not.toBe((first.body as { identity_id: string }).identity_id);
  });

  it("refuses a basis that imitates the erasure marker, so no link can look erased", async () => {
    const { core } = await make();
    const trust = product(core, await serviceToken(core, "wasla-trust"));
    const imitation = await trust.link("trust-acc-1", "phone", "erased:00000000-0000-4000-8000-000000000000");
    expect(imitation.status).toBe(400);
  });

  it("is refused without a product's service credential", async () => {
    const { core } = await make();
    const anonymous = await core.router.handle({
      method: "POST",
      url: "/v1/account-links/erase",
      body: { account_id: "trust-acc-1", reason: "the person was erased in the product" },
      headers: {},
    });
    expect(anonymous.status).toBe(401);
  });
});
