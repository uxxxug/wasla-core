/**
 * Role ceiling on `POST /v1/memberships` (audit finding F-AUTHZ-1, 2026-12-16).
 *
 * Measured on `main` at de51944 before any edit: an `org_admin` holds
 * `organization.write` inside its own tenant, and the route checked only that
 * permission. The `roles` enum accepted every role, so an `org_admin` could
 * grant `platform_admin` (or `service`) to a colleague inside its own
 * organization. Roles are not scoped per membership — `authenticate` unions the
 * roles of every membership and `authorize` lets `platform_admin` act in any
 * organization — so the grantee became a platform administrator over every
 * tenant: it read a foreign organization (200) and held `events.replay`,
 * `events.revive` and `session.issue`.
 *
 * The rule now: a caller may grant only roles it could exercise itself without
 * crossing a tenant — `org_admin`, `org_member` and `support_agent` need
 * `organization.write` on the target organization; `platform_admin` and
 * `service` are platform-wide roles and need a `platform_admin` caller.
 */
import { describe, expect, it } from "vitest";
import { createCoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";

async function fixture() {
  const clock = new FixedClock(new Date("2026-06-01T00:00:00.000Z"));
  const core = createCoreApp({ clock, persistence: memoryPersistence(clock), rateLimit: false });
  const tenant = await core.organization.create({ name: "Tenant A", country_code: "SA", correlation_id: "ceiling" });
  const foreign = await core.organization.create({ name: "Tenant B", country_code: "SA", correlation_id: "ceiling" });
  const person = async (ref: string) =>
    (await core.identity.registerIdentity({ channel_type: "web", external_id: ref, correlation_id: "ceiling" }))
      .principal.principal_id;
  const tokenFor = async (principal_id: string) =>
    (await core.identity.issueSession({ principal_id, channel_type: "web", correlation_id: "ceiling" })).token;

  const platformAdmin = await person("platform-admin");
  await core.identity.grantMembership({
    principal_id: platformAdmin,
    organization_id: tenant.organization_id,
    roles: ["platform_admin"],
    correlation_id: "ceiling",
  });
  const orgAdmin = await person("org-admin");
  await core.identity.grantMembership({
    principal_id: orgAdmin,
    organization_id: tenant.organization_id,
    roles: ["org_admin"],
    correlation_id: "ceiling",
  });
  return {
    core,
    tenantId: tenant.organization_id,
    foreignId: foreign.organization_id,
    person,
    tokenFor,
    orgAdminToken: await tokenFor(orgAdmin),
    platformAdminToken: await tokenFor(platformAdmin),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function grant(f: Fixture, token: string, principal_id: string, organization_id: string, roles: string[]) {
  return await f.core.router.handle({
    method: "POST",
    url: "/v1/memberships",
    headers: { authorization: `Bearer ${token}` },
    body: { principal_id, organization_id, roles },
  });
}

describe("membership role ceiling", () => {
  for (const role of ["platform_admin", "service", "support_agent"]) {
    it(`refuses an org_admin granting ${role} inside its own organization`, async () => {
      const f = await fixture();
      const colleague = await f.person(`colleague-${role}`);
      const granted = await grant(f, f.orgAdminToken, colleague, f.tenantId, [role]);
      expect(granted.status).toBe(403);
      // Nothing was written: the colleague still cannot read a foreign tenant.
      const read = await f.core.router.handle({
        method: "GET",
        url: `/v1/organizations/${f.foreignId}`,
        headers: { authorization: `Bearer ${await f.tokenFor(colleague)}` },
      });
      expect(read.status).toBe(403);
    });
  }

  it("refuses the role even when mixed with a role the caller may grant", async () => {
    const f = await fixture();
    const colleague = await f.person("colleague-mixed");
    const granted = await grant(f, f.orgAdminToken, colleague, f.tenantId, ["org_member", "platform_admin"]);
    expect(granted.status).toBe(403);
  });

  for (const role of ["org_admin", "org_member"]) {
    it(`still lets an org_admin grant ${role} inside its own organization`, async () => {
      const f = await fixture();
      const colleague = await f.person(`tenant-${role}`);
      const granted = await grant(f, f.orgAdminToken, colleague, f.tenantId, [role]);
      expect(granted.status).toBe(201);
    });
  }

  for (const role of ["platform_admin", "service", "support_agent"]) {
    it(`still lets a platform_admin grant ${role}`, async () => {
      const f = await fixture();
      const colleague = await f.person(`platform-${role}`);
      const granted = await grant(f, f.platformAdminToken, colleague, f.tenantId, [role]);
      expect(granted.status).toBe(201);
    });
  }

  // F-AUTHZ-3: support_agent is a REVIEWER_ROLE, so a grant of it in any one
  // tenant made the grantee a reviewer of every account-link case.
  it("an org_admin cannot mint an account-link reviewer", async () => {
    const f = await fixture();
    const colleague = await f.person("would-be-reviewer");
    expect((await grant(f, f.orgAdminToken, colleague, f.tenantId, ["support_agent"])).status).toBe(403);
    const queue = await f.core.router.handle({
      method: "GET",
      url: "/v1/account-link-review-cases",
      headers: { authorization: `Bearer ${await f.tokenFor(colleague)}` },
    });
    expect(queue.status).toBe(403);
  });

  it("records who granted a membership in the audit entry", async () => {
    const f = await fixture();
    const colleague = await f.person("audited-colleague");
    const granted = await grant(f, f.orgAdminToken, colleague, f.tenantId, ["org_member"]);
    expect(granted.status).toBe(201);
    const membershipId = (granted.body as { membership_id: string }).membership_id;
    const entries = (await f.core.audit.forEntity("membership", membershipId)).filter(
      (e) => e.action === "membership.granted",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.actor_type).toBe("principal");
    expect(entries[0]!.actor_id).toBeTypeOf("string");
    expect(entries[0]!.actor_id).not.toBe(colleague);
  });
});

/**
 * F-AUTHZ-2: permissions were the union over every membership, and `authorize`
 * only asked whether the caller was a member of the target organization. So an
 * `org_admin` of tenant A who was a mere `org_member` of tenant B held
 * `organization.write` in B. Measured on #154 head ab8c830: the grant below
 * answered 201.
 */
describe("organization-scoped permissions", () => {
  async function twoTenants() {
    const f = await fixture();
    const dual = await f.person("dual-member");
    await f.core.identity.grantMembership({
      principal_id: dual,
      organization_id: f.tenantId,
      roles: ["org_admin"],
      correlation_id: "ceiling",
    });
    await f.core.identity.grantMembership({
      principal_id: dual,
      organization_id: f.foreignId,
      roles: ["org_member"],
      correlation_id: "ceiling",
    });
    return { ...f, dual, dualToken: await f.tokenFor(dual) };
  }

  it("an org_admin of A who is only an org_member of B cannot grant in B", async () => {
    const f = await twoTenants();
    const victim = await f.person("b-victim");
    const granted = await grant(f, f.dualToken, victim, f.foreignId, ["org_admin"]);
    expect(granted.status).toBe(403);
    // and no membership was written: the victim's token still holds no organization
    const who = await f.core.identity.authenticate(await f.tokenFor(victim));
    expect(who.organization_ids).toEqual([]);
  });

  it("the same principal still administers A", async () => {
    const f = await twoTenants();
    const colleague = await f.person("a-colleague");
    expect((await grant(f, f.dualToken, colleague, f.tenantId, ["org_member"])).status).toBe(201);
  });

  it("the org_member role in B still reads B", async () => {
    const f = await twoTenants();
    const read = await f.core.router.handle({
      method: "GET",
      url: `/v1/organizations/${f.foreignId}`,
      headers: { authorization: `Bearer ${f.dualToken}` },
    });
    expect(read.status).toBe(200);
  });

  it("a scoped permission from A does not apply in B (service level)", async () => {
    const f = await twoTenants();
    const actor = await f.core.identity.authenticate(f.dualToken);
    await expect(f.core.identity.authorize(actor, "organization.write", f.foreignId)).rejects.toThrow();
    await expect(f.core.identity.authorize(actor, "organization.write", f.tenantId)).resolves.toBeDefined();
    await expect(f.core.identity.authorize(actor, "organization.read", f.foreignId)).resolves.toBeDefined();
  });

  it("a principal not built by authenticate is refused any scoped permission (fail closed)", async () => {
    const f = await twoTenants();
    const real = await f.core.identity.authenticate(f.dualToken);
    const forged = { ...real };
    await expect(f.core.identity.authorize(forged, "organization.read", f.tenantId)).rejects.toThrow(/unauthenticated|not issued/i);
  });
});
