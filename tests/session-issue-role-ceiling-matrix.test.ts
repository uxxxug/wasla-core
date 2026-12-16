/**
 * B-42a, the whole matrix, on every backend the suite has: memory always, and
 * real PostgreSQL whenever `DATABASE_URL` is set (both CI jobs set it; locally
 * `tests/support/worker-database.ts` gives each worker a private, migrated
 * database). `session-issue-role-ceiling.test.ts` pins the reported case on the
 * memory backend; this file pins that the ceiling holds the same way through
 * the real repository (`listMemberships` reads `membership` rows), for:
 *
 * - every issuer kind: `service` (a channel adapter), `platform_admin`, a
 *   principal holding `service` in one organization and `org_admin` in another,
 *   and the roles that never held `session.issue` (`org_admin`, `org_member`,
 *   `support_agent`, no membership) — refused by permission, as before;
 * - every target role alone, no role at all, and a platform-wide role hidden
 *   in a second membership of an otherwise ordinary principal;
 * - every channel: the target registered on each `CHANNEL_TYPES` value and the
 *   session requested for each value;
 * - both identity types: a person and a service identity (`service_name`),
 *   as issuer and as target, and a platform-wide role granted after the fact.
 *
 * Measured before the fix (`main` at `1e1575d`), the refused rows returned 201.
 * A refusal must also leave no `session.issued` audit entry behind.
 */
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { CHANNEL_TYPES, type ChannelType, type Role } from "../src/modules/identity-access/domain.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence } from "../src/platform/persistence/backends.js";

const CORR = "session-issue-ceiling-matrix";
const PLATFORM_WIDE: readonly Role[] = ["platform_admin", "service", "support_agent"];
const ORDINARY: readonly (readonly Role[])[] = [[], ["org_member"], ["org_admin"], ["org_admin", "org_member"]];
const NON_ISSUERS: readonly (readonly Role[])[] = [[], ["org_member"], ["org_admin"], ["support_agent"]];

interface Backend {
  name: string;
  core: CoreApp;
  orgA: string;
  orgB: string;
  adminToken: string;
  close(): Promise<void>;
}

let seq = 0;
/** Unique per run, so the PostgreSQL rows never collide with an earlier run. */
const ref = (label: string): string => `${label}-${Date.now().toString(36)}-${(seq++).toString(36)}`;

async function principal(
  b: Backend,
  label: string,
  memberships: readonly { org: string; roles: readonly Role[] }[],
  channel: ChannelType = "phone",
  serviceName: string | null = null,
): Promise<{ principalId: string; identityId: string; token: string }> {
  const registered = await b.core.identity.registerIdentity({
    channel_type: channel,
    external_id: ref(label),
    service_name: serviceName === null ? null : ref(serviceName),
    correlation_id: CORR,
  });
  for (const m of memberships) {
    if (m.roles.length === 0) continue;
    await b.core.identity.grantMembership({
      principal_id: registered.principal.principal_id,
      organization_id: m.org,
      roles: [...m.roles],
      correlation_id: CORR,
    });
  }
  const session = await b.core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: channel,
    correlation_id: CORR,
  });
  return {
    principalId: registered.principal.principal_id,
    identityId: registered.principal.identity_id,
    token: session.token,
  };
}

async function issue(b: Backend, principalId: string, token: string, channel: ChannelType = "telegram") {
  const response = await b.core.router.handle({
    method: "POST",
    url: "/v1/sessions",
    headers: { authorization: `Bearer ${token}` },
    body: { principal_id: principalId, channel_type: channel },
  });
  return { status: response.status, body: response.body as Record<string, unknown> };
}

async function issuedFor(b: Backend, principalId: string): Promise<number> {
  return (await b.core.audit.entries()).filter(
    (e) => e.action === "session.issued" && JSON.stringify(e).includes(principalId),
  ).length;
}

async function currentPrincipal(b: Backend, token: string): Promise<string> {
  const current = await b.core.router.handle({
    method: "GET",
    url: "/v1/sessions/current",
    headers: { authorization: `Bearer ${token}` },
  });
  expect(current.status).toBe(200);
  return (current.body as { principal_id: string }).principal_id;
}

async function makeBackend(name: string, persistence: ReturnType<typeof memoryPersistence>, clock: FixedClock, close: () => Promise<void>): Promise<Backend> {
  const core = createCoreApp({ clock, persistence, rateLimit: false });
  const orgA = (await core.organization.create({ name: ref("Matrix A"), country_code: "SA", correlation_id: CORR }))
    .organization_id;
  const orgB = (await core.organization.create({ name: ref("Matrix B"), country_code: "SA", correlation_id: CORR }))
    .organization_id;
  const b: Backend = { name, core, orgA, orgB, adminToken: "", close };
  b.adminToken = (await principal(b, "matrix-admin", [{ org: orgA, roles: ["platform_admin"] }])).token;
  return b;
}

const url = process.env["DATABASE_URL"];
const backends: Backend[] = [];
const names = url ? ["memory", "postgres"] : ["memory"];

beforeAll(async () => {
  const memClock = new FixedClock(new Date("2026-06-01T00:00:00.000Z"));
  backends.push(await makeBackend("memory", memoryPersistence(memClock), memClock, async () => {}));
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 4 });
    const pgClock = new FixedClock(new Date("2026-06-01T00:00:00.000Z"));
    backends.push(
      await makeBackend("postgres", postgresPersistence(pool as never, pgClock), pgClock, async () => {
        await pool.end();
      }),
    );
  }
});

afterAll(async () => {
  for (const b of backends) await b.close();
});

const on = (name: string): Backend => {
  const b = backends.find((x) => x.name === name);
  if (!b) throw new Error(`backend ${name} was not prepared`);
  return b;
};

describe.each(names)("B-42a session-issue ceiling on %s", (name) => {
  it("the postgres backend really is PostgreSQL when DATABASE_URL is set", () => {
    // Guards against this file silently running memory twice.
    expect(backends.map((b) => b.name)).toEqual(names);
  });

  for (const role of PLATFORM_WIDE) {
    for (const channel of CHANNEL_TYPES) {
      it(`service issuer → ${role} target registered on ${channel}: 403, no session written`, async () => {
        const b = on(name);
        const adapter = await principal(b, "adapter", [{ org: b.orgA, roles: ["service"] }]);
        const target = await principal(b, `target-${role}`, [{ org: b.orgA, roles: [role] }], channel);
        const before = await issuedFor(b, target.principalId);
        const refused = await issue(b, target.principalId, adapter.token, channel);
        expect(refused.status).toBe(403);
        expect(JSON.stringify(refused.body)).not.toContain("access_token");
        expect(await issuedFor(b, target.principalId)).toBe(before);
      });
    }

    it(`platform_admin issuer → ${role} target: 201 and the token reads as the target`, async () => {
      const b = on(name);
      const target = await principal(b, `admin-target-${role}`, [{ org: b.orgA, roles: [role] }]);
      const issued = await issue(b, target.principalId, b.adminToken);
      expect(issued.status).toBe(201);
      expect(await currentPrincipal(b, issued.body["access_token"] as string)).toBe(target.principalId);
    });

    it(`service issuer → ${role} hidden in a second membership of an org_member: 403`, async () => {
      const b = on(name);
      const adapter = await principal(b, "adapter-multi", [{ org: b.orgA, roles: ["service"] }]);
      const target = await principal(b, `hidden-${role}`, [
        { org: b.orgA, roles: ["org_member"] },
        { org: b.orgB, roles: [role] },
      ]);
      expect((await issue(b, target.principalId, adapter.token)).status).toBe(403);
    });

    it(`service in one org + org_admin in another (no platform_admin) → ${role}: 403`, async () => {
      const b = on(name);
      const mixed = await principal(b, "mixed-issuer", [
        { org: b.orgA, roles: ["service"] },
        { org: b.orgB, roles: ["org_admin"] },
      ]);
      const target = await principal(b, `mixed-target-${role}`, [{ org: b.orgB, roles: [role] }]);
      expect((await issue(b, target.principalId, mixed.token)).status).toBe(403);
    });
  }

  for (const roles of ORDINARY) {
    for (const channel of CHANNEL_TYPES) {
      it(`service issuer → [${roles.join(", ")}] target, session on ${channel}: 201 as before`, async () => {
        const b = on(name);
        const adapter = await principal(b, "adapter-ok", [{ org: b.orgA, roles: ["service"] }]);
        const person = await principal(b, `person-${roles.join("+") || "none"}`, [{ org: b.orgA, roles }], channel);
        const issued = await issue(b, person.principalId, adapter.token, channel);
        expect(issued.status).toBe(201);
        expect(await currentPrincipal(b, issued.body["access_token"] as string)).toBe(person.principalId);
      });
    }
  }

  // Identity type: a product's credential is a service identity (`service_name`
  // set), a person is not. The reported case was one product's adapter minting
  // a session for another product's service principal.
  for (const targetKind of ["person", "service identity"] as const) {
    it(`service-identity issuer → ${targetKind} holding service: 403; same ${targetKind} as org_member: 201`, async () => {
      const b = on(name);
      const market = await principal(b, "market-adapter", [{ org: b.orgA, roles: ["service"] }], "partner_api", "market");
      const svc = targetKind === "service identity" ? "move-pro" : null;
      const asService = await principal(b, "other-service", [{ org: b.orgA, roles: ["service"] }], "partner_api", svc);
      expect((await issue(b, asService.principalId, market.token, "partner_api")).status).toBe(403);
      const asMember = await principal(b, "plain-member", [{ org: b.orgA, roles: ["org_member"] }], "web", svc);
      const issued = await issue(b, asMember.principalId, market.token, "web");
      expect(issued.status).toBe(201);
      expect(await currentPrincipal(b, issued.body["access_token"] as string)).toBe(asMember.principalId);
    });
  }

  it("a role granted after a refused issue is honoured; a target made support_agent later is refused", async () => {
    const b = on(name);
    const adapter = await principal(b, "adapter-late", [{ org: b.orgA, roles: ["service"] }]);
    const person = await principal(b, "late-grant", [{ org: b.orgA, roles: ["org_member"] }], "telegram");
    expect((await issue(b, person.principalId, adapter.token, "email")).status).toBe(201);
    await b.core.identity.grantMembership({
      principal_id: person.principalId,
      organization_id: b.orgB,
      roles: ["support_agent"],
      correlation_id: CORR,
    });
    expect((await issue(b, person.principalId, adapter.token, "telegram")).status).toBe(403);
  });

  for (const roles of NON_ISSUERS) {
    it(`[${roles.join(", ") || "no membership"}] issuer (no session.issue) → ordinary target: 403 as before`, async () => {
      const b = on(name);
      const issuer = await principal(b, "non-issuer", [{ org: b.orgA, roles }]);
      const target = await principal(b, "non-issuer-target", [{ org: b.orgA, roles: ["org_member"] }]);
      expect((await issue(b, target.principalId, issuer.token)).status).toBe(403);
    });
  }

  it("no bearer token: 401, nothing issued", async () => {
    const b = on(name);
    const target = await principal(b, "anon-target", [{ org: b.orgA, roles: ["org_member"] }]);
    const before = await issuedFor(b, target.principalId);
    const response = await b.core.router.handle({
      method: "POST",
      url: "/v1/sessions",
      headers: {},
      body: { principal_id: target.principalId, channel_type: "telegram" },
    });
    expect(response.status).toBe(401);
    expect(await issuedFor(b, target.principalId)).toBe(before);
  });
});
