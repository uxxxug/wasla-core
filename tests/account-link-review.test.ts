/**
 * The account-link review system (ADR 0031), against both backends.
 *
 * The property under test is not "a case row exists". It is that a conflict a
 * product cannot resolve on its own becomes a case with a stable id, an owner,
 * a decision and an appeal — and that no step in that lifecycle ever links,
 * unlinks or merges an account. The account links are asserted unchanged after
 * every reviewer action, because a review system that quietly resolves the
 * conflict by editing the links would pass a weaker suite and break ADR 0027.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { REVIEW_APPEAL_WINDOW_MS } from "../src/modules/identity-access/account-link-review.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-12T09:00:00.000Z");
const VERIFIED = "2026-12-12T08:59:00.000Z";
const LATER = "2026-12-12T09:05:00.000Z";

interface Backend {
  name: string;
  enabled: boolean;
  make(): Promise<{ core: CoreApp; store: Persistence; clock: FixedClock }>;
  close(): Promise<void>;
}

/**
 * Postgres is one database shared by every test in this file, so each test
 * truncates before it seeds — the same arrangement `account-links.test.ts`
 * uses. Without it a link written by one test is an existing link in the next,
 * and the "first link" assertion silently measures idempotency instead.
 */
const TABLES = `account_link_review_case, account_link, membership, session, principal, identity_link,
  identity, organization, outbox, inbox, inbound_event, audit_entry, idempotency_key`;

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

/** A person who may review: a real principal, never a service. */
async function reviewerToken(
  core: CoreApp,
  name: string,
  roles: ("support_agent" | "platform_admin")[] = ["support_agent"],
): Promise<{ token: string; principalId: string }> {
  const org = await core.organization.create({ name, country_code: "SA", correlation_id: "c" });
  const registered = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: `${name}-credential`,
    display_name: name,
    correlation_id: "c",
  });
  await core.identity.grantMembership({
    principal_id: registered.principal.principal_id,
    organization_id: org.organization_id,
    roles,
    correlation_id: "c",
  });
  const { token } = await core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: "c",
  });
  return { token, principalId: registered.principal.principal_id };
}

function product(core: CoreApp, token: string) {
  const headers = { authorization: `Bearer ${token}` };
  return {
    link: (body: Record<string, unknown>) =>
      core.router.handle({ method: "POST", url: "/v1/account-links", body, headers }),
    get: (accountId: string) =>
      core.router.handle({ method: "GET", url: `/v1/account-links/${encodeURIComponent(accountId)}`, headers }),
    review: (id: string) =>
      core.router.handle({
        method: "GET",
        url: `/v1/account-link-review-cases/${encodeURIComponent(id)}`,
        headers,
      }),
    appeal: (id: string, reason: string) =>
      core.router.handle({
        method: "POST",
        url: `/v1/account-link-review-cases/${encodeURIComponent(id)}/appeal`,
        body: { reason },
        headers,
      }),
  };
}

function reviewer(core: CoreApp, token: string) {
  const headers = { authorization: `Bearer ${token}` };
  const post = (id: string, action: string, body: Record<string, unknown>) =>
    core.router.handle({
      method: "POST",
      url: `/v1/account-link-review-cases/${encodeURIComponent(id)}/${action}`,
      body,
      headers,
    });
  return {
    queue: (query = "") =>
      core.router.handle({ method: "GET", url: `/v1/account-link-review-cases${query}`, headers }),
    get: (id: string) =>
      core.router.handle({
        method: "GET",
        url: `/v1/account-link-review-cases/${encodeURIComponent(id)}`,
        headers,
      }),
    assign: (id: string, reviewerPrincipalId: string) => post(id, "assign", { reviewer_principal_id: reviewerPrincipalId }),
    requestInformation: (id: string, reason: string) => post(id, "information-request", { reason }),
    provideInformation: (id: string, reason: string) => post(id, "information-response", { reason }),
    decide: (id: string, decision: "upheld" | "dismissed", reason: string) => post(id, "decision", { decision, reason }),
  };
}

function linkBody(accountId: string, externalId: string, overrides: Record<string, unknown> = {}) {
  return { account_id: accountId, channel_type: "telegram", external_id: externalId, verified_at: VERIFIED, ...overrides };
}

const body = (response: { body?: unknown }) => response.body as Record<string, unknown>;

/** Finds a key anywhere in an error body, so the path between is not the test. */
function find(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (key in record) return record[key];
  for (const nested of Object.values(record)) {
    const found = find(nested, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

const caseIdOf = (response: { body?: unknown }) => {
  const id = find(response.body, "review_case_id");
  expect(typeof id).toBe("string");
  return id as string;
};

afterAll(async () => {
  for (const backend of backends) await backend.close();
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`account-link review (${backend.name})`, () => {
    let core: CoreApp;
    let store: Persistence;
    let clock: FixedClock;
    let market: ReturnType<typeof product>;
    let move: ReturnType<typeof product>;
    let agent: ReturnType<typeof reviewer>;
    let agentId: string;

    beforeEach(async () => {
      ({ core, store, clock } = await backend.make());
      market = product(core, await serviceToken(core, "wasla-market"));
      move = product(core, await serviceToken(core, "wasla-move"));
      const reviewerCredential = await reviewerToken(core, "support-one");
      agent = reviewer(core, reviewerCredential.token);
      agentId = reviewerCredential.principalId;
    });

    /** Forces a conflict: the same account in one product claimed by two channels. */
    async function openConflict(): Promise<string> {
      const linked = await market.link(linkBody("mkt-user-1", "tg-1001"));
      expect(linked.status).toBe(201);
      const refused = await market.link(linkBody("mkt-user-1", "tg-1002"));
      expect(refused.status).toBe(409);
      return caseIdOf(refused);
    }

    it("opens one case for a conflict, names it in the 409, and a retry is the same case", async () => {
      const linked = await market.link(linkBody("mkt-user-1", "tg-1001"));
      const first = await market.link(linkBody("mkt-user-1", "tg-1002"));
      expect(first.status).toBe(409);
      const id = caseIdOf(first);

      const repeat = await market.link(linkBody("mkt-user-1", "tg-1002"));
      expect(repeat.status).toBe(409);
      expect(caseIdOf(repeat)).toBe(id);

      // One case, not two: the retry found the live case for the same account.
      const queue = await agent.queue();
      expect(queue.status).toBe(200);
      expect(body(queue)["cases"]).toHaveLength(1);

      const read = await market.review(id);
      expect(read.status).toBe(200);
      expect(body(read)).toMatchObject({
        review_case_id: id,
        system: "wasla-market",
        account_id: "mkt-user-1",
        conflict_kind: "account_linked_elsewhere",
        status: "open",
        decision: null,
        assigned: false,
      });
      // The conflict changed nothing: the original link is still the only one.
      const after = await market.get("mkt-user-1");
      expect(body(after)["identity_id"]).toBe(body(linked)["identity_id"]);
    });

    it("does not let one product read another product's case", async () => {
      const id = await openConflict();
      expect((await move.review(id)).status).toBe(404);
      expect((await move.appeal(id, "let us see that case")).status).toBe(404);
      // A case that does not exist answers the same 404, so nothing is confirmed.
      expect((await move.review("00000000-0000-4000-8000-000000000000")).status).toBe(404);
    });

    it("refuses the queue and the reviewer acts to a product service credential", async () => {
      const id = await openConflict();
      expect((await market.review(id)).status).toBe(200); // its own case
      const queue = await core.router.handle({
        method: "GET",
        url: "/v1/account-link-review-cases",
        headers: { authorization: `Bearer ${await serviceToken(core, "wasla-trust")}` },
      });
      expect(queue.status).toBe(403);
      const assign = await core.router.handle({
        method: "POST",
        url: `/v1/account-link-review-cases/${id}/assign`,
        body: { reviewer_principal_id: agentId },
        headers: { authorization: `Bearer ${await serviceToken(core, "wasla-trust")}` },
      });
      expect(assign.status).toBe(403);
    });

    it("assigns to a reviewer, and only the assigned reviewer decides", async () => {
      const id = await openConflict();
      const other = await reviewerToken(core, "support-two");
      const otherAgent = reviewer(core, other.token);

      const assigned = await agent.assign(id, agentId);
      expect(assigned.status).toBe(200);
      expect(body(assigned)).toMatchObject({ status: "in_review", assigned: true });

      // A different reviewer cannot decide another's case.
      expect((await otherAgent.decide(id, "dismissed", "looks fine to me")).status).toBe(403);

      const decided = await agent.decide(id, "upheld", "the second channel is a different person");
      expect(decided.status).toBe(200);
      expect(body(decided)).toMatchObject({
        status: "resolved_upheld",
        decision: "upheld",
        decision_reason: "the second channel is a different person",
      });
      expect(body(decided)["resolved_at"]).toBe(clock.now().toISOString());
    });

    it("refuses a decision before the case is assigned, and records no decision", async () => {
      const id = await openConflict();
      const early = await agent.decide(id, "upheld", "no assignment yet");
      expect(early.status).toBe(403);
      const read = await agent.get(id);
      expect(body(read)).toMatchObject({ status: "open", decision: null });
    });

    it("moves through awaiting information and back without resolving", async () => {
      const id = await openConflict();
      await agent.assign(id, agentId);
      const asked = await agent.requestInformation(id, "which of the two channels is yours?");
      expect(asked.status).toBe(200);
      expect(body(asked)).toMatchObject({ status: "awaiting_information" });
      // The decision is refused while information is outstanding.
      expect((await agent.decide(id, "upheld", "deciding early")).status).toBe(409);

      const answered = await agent.provideInformation(id, "the product supplied the ownership proof");
      expect(answered.status).toBe(200);
      expect(body(answered)).toMatchObject({ status: "in_review" });
      expect((await agent.decide(id, "dismissed", "same person, proof accepted")).status).toBe(200);
    });

    it("appeals a resolved case within 72 hours and refuses it after", async () => {
      const id = await openConflict();
      await agent.assign(id, agentId);
      await agent.decide(id, "upheld", "distinct people");
      expect((await market.appeal(id, "we believe the proof was misread")).status).toBe(200);
      expect(body(await market.review(id))).toMatchObject({ status: "reopened" });

      // The appeal is decided again, and only then does the window run out. The
      // clock moves past 72 hours, so credentials issued before it have expired
      // and the product comes back with a fresh session.
      await agent.assign(id, agentId); // reopened -> in_review
      await agent.decide(id, "upheld", "reviewed again");
      clock.advance(REVIEW_APPEAL_WINDOW_MS + 1);
      const freshMarket = product(core, await serviceToken(core, "wasla-market"));
      const late = await freshMarket.appeal(id, "one more look please");
      expect(late.status).toBe(409);
      expect(body(await freshMarket.review(id))).toMatchObject({ status: "resolved_upheld" });
    });

    it("leaves every account link untouched through the whole lifecycle", async () => {
      const id = await openConflict();
      const linked = await market.get("mkt-user-1");
      const identityId = body(linked)["identity_id"] as string;
      await agent.assign(id, agentId);
      await agent.requestInformation(id, "evidence?");
      await agent.provideInformation(id, "evidence supplied");
      await agent.decide(id, "upheld", "distinct people");
      await market.appeal(id, "appealing");

      const links = await store.identity.listAccountLinksForIdentity(identityId);
      expect(links.map((l) => `${l.system}:${l.account_id}`)).toEqual(["wasla-market:mkt-user-1"]);
      // The refused channel was never linked: a case does not create identity or link.
      expect(await store.identity.findLink("telegram", "tg-1002")).toBeUndefined();
    });

    it("appends one audit entry per action, and never rewrites an earlier one", async () => {
      const id = await openConflict();
      // One second apart, because audit entries written in the same millisecond
      // tie on `occurred_at` and the two backends break the tie differently: the
      // memory log keeps insertion order, Postgres orders by the random id. The
      // property here is chronological append, so give it a chronology.
      clock.advance(1_000);
      await agent.assign(id, agentId);
      clock.advance(1_000);
      await agent.decide(id, "dismissed", "the same person after all");
      clock.advance(1_000);
      await market.appeal(id, "we disagree");

      const entries = await core.audit.forEntity("account_link_review_case", id);
      const actions = entries.map((e) => e.action);
      expect(actions).toEqual([
        "account_link_review.opened",
        "account_link_review.assigned",
        "account_link_review.decided",
        "account_link_review.appealed",
      ]);
      // The opened entry still says what it said: append-only, not updated.
      expect(entries[0]?.metadata).toMatchObject({ conflict_kind: "account_linked_elsewhere" });
    });

    it("refuses a conditional update that lost the race, so only one transition wins", async () => {
      const id = await openConflict();
      const before = await store.identity.getReviewCase(id);
      expect(before?.status).toBe("open");
      const next = {
        ...before!,
        status: "in_review" as const,
        assigned_reviewer_principal_id: agentId,
        updated_at: clock.now().toISOString(),
      };
      const won = await core.boundary.run((scope) => store.identity.updateReviewCase(next, "open", scope));
      expect(won).toBe(true);
      // A second writer still holding the old status is refused, not silently applied.
      const lost = await core.boundary.run((scope) => store.identity.updateReviewCase(next, "open", scope));
      expect(lost).toBe(false);
    });

    it("assigns someone else only as a platform admin", async () => {
      const id = await openConflict();
      const adminCredential = await reviewerToken(core, "admin-one", ["platform_admin"]);
      const admin = reviewer(core, adminCredential.token);
      const assigned = await admin.assign(id, agentId);
      expect(assigned.status).toBe(200);
      expect(body(assigned)).toMatchObject({ status: "in_review", assigned: true });

      const other = await reviewerToken(core, "support-three");
      const notAdmin = reviewer(core, other.token);
      expect((await notAdmin.assign(id, agentId)).status).toBe(403);
    });

    it("rejects an unknown status filter and an out-of-range limit", async () => {
      expect((await agent.queue("?status=closed")).status).toBe(400);
      expect((await agent.queue("?limit=0")).status).toBe(400);
      expect((await agent.queue("?limit=201")).status).toBe(400);
      expect((await agent.queue("?status=open&limit=10")).status).toBe(200);
    });
  });
}

/**
 * The trigger is the barrier, not the service.
 *
 * Every test above drives the service, so a service that simply never issues a
 * bad UPDATE would pass them all while the table stayed writable by any other
 * SQL client. These tests therefore do not go through the app at all: they
 * issue the UPDATE and DELETE statements directly against PostgreSQL and
 * require the database itself to refuse them. Migration 0028 closed the path
 * where a same-status UPDATE could rewrite the evidence or the decision with no
 * transition to audit; these are the proofs that it is closed.
 */
describe.skipIf(!url)("account-link review immutability (PostgreSQL trigger, direct SQL)", () => {
  let core: CoreApp;
  let market: ReturnType<typeof product>;
  let agent: ReturnType<typeof reviewer>;
  let agentId: string;
  let otherReviewerId: string;

  const query = (text: string, values: unknown[] = []) => {
    if (!pool) throw new Error("the PostgreSQL pool is not open");
    return pool.query(text, values);
  };

  beforeEach(async () => {
    if (!pool) {
      const { Pool } = await import("pg");
      pool = new Pool({ connectionString: url, max: 8 });
    }
    await pool.query(`truncate ${TABLES} restart identity cascade`);
    const clock = new FixedClock(START);
    const store = postgresPersistence(pool as never, clock);
    core = createCoreApp({ clock, persistence: store, rateLimit: false });
    market = product(core, await serviceToken(core, "wasla-market"));
    const reviewerCredential = await reviewerToken(core, "support-one");
    agent = reviewer(core, reviewerCredential.token);
    agentId = reviewerCredential.principalId;
    otherReviewerId = (await reviewerToken(core, "support-two")).principalId;
  });

  /** Opens a real case through the product path, so the row is the one CORE writes. */
  async function openCase(): Promise<string> {
    expect((await market.link(linkBody("mkt-user-1", "tg-1001"))).status).toBe(201);
    const refused = await market.link(linkBody("mkt-user-1", "tg-1002"));
    expect(refused.status).toBe(409);
    return caseIdOf(refused);
  }

  it("refuses a same-status UPDATE that rewrites the evidence", async () => {
    const id = await openCase();
    await expect(
      query(`update account_link_review_case set evidence = $2 where review_case_id = $1`, [
        id,
        JSON.stringify({ rewritten: true }),
      ]),
    ).rejects.toThrow(/evidence is immutable/);
    const row = await query(`select evidence from account_link_review_case where review_case_id = $1`, [id]);
    expect(row.rows[0].evidence).not.toEqual({ rewritten: true });
  });

  it("refuses rewriting the evidence while moving the status", async () => {
    const id = await openCase();
    await expect(
      query(
        `update account_link_review_case
           set status = 'in_review', assigned_reviewer_principal_id = $2,
               evidence = $3, updated_at = now()
         where review_case_id = $1`,
        [id, agentId, JSON.stringify({ rewritten: true })],
      ),
    ).rejects.toThrow(/evidence is immutable/);
    const row = await query(`select status from account_link_review_case where review_case_id = $1`, [id]);
    expect(row.rows[0].status).toBe("open");
  });

  it("refuses a decision written without a status change", async () => {
    const id = await openCase();
    expect((await agent.assign(id, agentId)).status).toBe(200);
    await expect(
      query(`update account_link_review_case set decision_reason = $2 where review_case_id = $1`, [
        id,
        "written from psql",
      ]),
    ).rejects.toThrow(/decision is immutable outside a deciding transition/);
  });

  it("refuses a decision written on a transition that does not decide the case", async () => {
    const id = await openCase();
    expect((await agent.assign(id, agentId)).status).toBe(200);
    await expect(
      query(
        `update account_link_review_case
           set status = 'awaiting_information', decision = 'upheld', updated_at = now()
         where review_case_id = $1`,
        [id],
      ),
    ).rejects.toThrow(/decision is immutable outside a deciding transition/);
  });

  it("refuses changing the identity of a case after it opens", async () => {
    const id = await openCase();
    await expect(
      query(`update account_link_review_case set account_id = $2 where review_case_id = $1`, [
        id,
        "another-account",
      ]),
    ).rejects.toThrow(/identity of the case is immutable/);
    await expect(
      query(`update account_link_review_case set channel_external_id = $2 where review_case_id = $1`, [
        id,
        "tg-9999",
      ]),
    ).rejects.toThrow(/identity of the case is immutable/);
  });

  it("refuses deleting a review case", async () => {
    const id = await openCase();
    await expect(
      query(`delete from account_link_review_case where review_case_id = $1`, [id]),
    ).rejects.toThrow(/review cases are never deleted/);
  });

  it("still allows the operational update and the real transitions", async () => {
    const id = await openCase();
    // Reassignment is handling, not evidence: it must keep working.
    const assigned = await query(
      `update account_link_review_case
         set assigned_reviewer_principal_id = $2, updated_at = now()
       where review_case_id = $1`,
      [id, agentId],
    );
    expect(assigned.rowCount).toBe(1);
    const reassigned = await query(
      `update account_link_review_case
         set assigned_reviewer_principal_id = $2, updated_at = now()
       where review_case_id = $1`,
      [id, otherReviewerId],
    );
    expect(reassigned.rowCount).toBe(1);

    const reviewing = await query(
      `update account_link_review_case
         set status = 'in_review', assigned_reviewer_principal_id = $2, updated_at = now()
       where review_case_id = $1`,
      [id, agentId],
    );
    expect(reviewing.rowCount).toBe(1);

    const decided = await query(
      `update account_link_review_case
         set status = 'resolved_dismissed', decision = 'dismissed',
             decision_reason = 'decided from psql', resolved_at = now(),
             resolved_by_principal_id = $2, updated_at = now()
       where review_case_id = $1`,
      [id, agentId],
    );
    expect(decided.rowCount).toBe(1);

    const reopened = await query(
      `update account_link_review_case set status = 'reopened', updated_at = now() where review_case_id = $1`,
      [id],
    );
    expect(reopened.rowCount).toBe(1);
    // The decision the appeal is about is still there, unchanged.
    const row = await query(
      `select status, decision, decision_reason from account_link_review_case where review_case_id = $1`,
      [id],
    );
    expect(row.rows[0]).toMatchObject({
      status: "reopened",
      decision: "dismissed",
      decision_reason: "decided from psql",
    });
  });

  it("keeps the audit trail append-only under direct SQL", async () => {
    const id = await openCase();
    const before = await query(
      `select count(*)::int as n from audit_entry where entity_id = $1 and entity_type = 'account_link_review_case'`,
      [id],
    );
    await expect(
      query(`update audit_entry set action = 'rewritten' where entity_id = $1`, [id]),
    ).rejects.toThrow(/append-only/);
    await expect(query(`delete from audit_entry where entity_id = $1`, [id])).rejects.toThrow(
      /append-only/,
    );
    const after = await query(
      `select count(*)::int as n from audit_entry where entity_id = $1 and entity_type = 'account_link_review_case'`,
      [id],
    );
    expect(after.rows[0].n).toBe(before.rows[0].n);
  });
});

/**
 * The same refusals on both engines.
 *
 * The trigger above is PostgreSQL's; the memory store has its own statement of
 * the rule in `transition-rules.ts`. If only one refuses, the in-memory suite is
 * a green light for a write production will reject — or worse, the reverse.
 * These tests call the repository directly, so they measure the rule rather than
 * the service that happens to respect it.
 */
for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`account-link review immutability (${backend.name}, repository)`, () => {
    let core: CoreApp;
    let store: Persistence;
    let market: ReturnType<typeof product>;

    beforeEach(async () => {
      const made = await backend.make();
      core = made.core;
      store = made.store;
      market = product(core, await serviceToken(core, "wasla-market"));
    });

    async function openCase() {
      expect((await market.link(linkBody("mkt-user-1", "tg-1001"))).status).toBe(201);
      const refused = await market.link(linkBody("mkt-user-1", "tg-1002"));
      expect(refused.status).toBe(409);
      const id = caseIdOf(refused);
      const found = await store.identity.getReviewCase(id);
      if (!found) throw new Error("the review case the conflict opened is not readable");
      return found;
    }

    it("refuses rewritten evidence without a status change", async () => {
      const reviewCase = await openCase();
      await expect(
        store.identity.updateReviewCase(
          { ...reviewCase, evidence: { rewritten: true } },
          reviewCase.status,
          NO_SCOPE,
        ),
      ).rejects.toThrow(/evidence is immutable/);
      expect((await store.identity.getReviewCase(reviewCase.review_case_id))?.evidence).toEqual(
        reviewCase.evidence,
      );
    });

    it("refuses a decision written without a deciding transition", async () => {
      const reviewCase = await openCase();
      await expect(
        store.identity.updateReviewCase(
          { ...reviewCase, decision_reason: "written directly" },
          reviewCase.status,
          NO_SCOPE,
        ),
      ).rejects.toThrow(/decision is immutable outside a deciding transition/);
    });

    it("refuses a changed identity", async () => {
      const reviewCase = await openCase();
      await expect(
        store.identity.updateReviewCase(
          { ...reviewCase, account_id: "another-account" },
          reviewCase.status,
          NO_SCOPE,
        ),
      ).rejects.toThrow(/identity of the case is immutable/);
    });

    it("still allows the operational update", async () => {
      const reviewCase = await openCase();
      const moved = await store.identity.updateReviewCase(
        { ...reviewCase, updated_at: LATER },
        reviewCase.status,
        NO_SCOPE,
      );
      expect(moved).toBe(true);
      expect((await store.identity.getReviewCase(reviewCase.review_case_id))?.updated_at).toBe(LATER);
    });
  });
}
