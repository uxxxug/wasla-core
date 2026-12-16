/**
 * B-42a: a `service` credential may not mint a session for a principal that
 * holds a platform-wide role.
 *
 * Measured on `main` at `1e1575d`, before any edit, against the real router:
 * a principal holding only `service` (a channel adapter, e.g. Market's) asked
 * `POST /v1/sessions` for the `principal_id` of a `platform_admin` and got
 * `201`; the token read `GET /v1/sessions/current` as `platform_admin`. The same
 * adapter could mint a session for **another product's** `service` principal
 * (Move Pro's) and so act as that product, for example on routes that only
 * Move Pro's credential may call. A principal id is not a secret (it is
 * returned by memberships, sessions/current and audit reads).
 *
 * What this file pins, and what it does not. Who a channel adapter may speak
 * for in general is B-42 and stays an owner decision (scope by channel, signed
 * assertion, or "only principals it registered"). This file closes only the
 * part no option of B-42 would keep: a credential below `platform_admin`
 * becoming `platform_admin`, another `service`, or a `support_agent` (a
 * platform-wide account-link reviewer). That needs a `platform_admin` issuer,
 * the same ceiling `POST /v1/memberships` applies to granting those roles
 * (audit F-AUTHZ-1/3). Ordinary people, org members and org admins are not
 * affected: an adapter still issues for them (`201`), as before.
 *
 * No database: memory backend, so this gate runs in both CI jobs.
 */
import { describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";
import type { Role } from "../src/modules/identity-access/domain.js";

const CORR = "session-issue-ceiling";

interface Fixture {
  core: CoreApp;
  organizationId: string;
  adminToken: string;
}

async function fixture(): Promise<Fixture> {
  const clock = new FixedClock(new Date("2026-06-01T00:00:00.000Z"));
  const core = createCoreApp({ clock, persistence: memoryPersistence(clock), rateLimit: false });
  const organization = await core.organization.create({ name: "Ceiling Org", country_code: "SA", correlation_id: CORR });
  const fix: Fixture = { core, organizationId: organization.organization_id, adminToken: "" };
  fix.adminToken = (await principalWith(fix, "ceiling-admin", ["platform_admin"])).token;
  return fix;
}

/** Minted in process: `POST /v1/sessions` is the surface under test. */
async function principalWith(
  fix: Fixture,
  reference: string,
  roles: readonly Role[] = [],
): Promise<{ principalId: string; token: string }> {
  const registered = await fix.core.identity.registerIdentity({
    channel_type: "phone",
    external_id: reference,
    correlation_id: CORR,
  });
  if (roles.length > 0) {
    await fix.core.identity.grantMembership({
      principal_id: registered.principal.principal_id,
      organization_id: fix.organizationId,
      roles: [...roles],
      correlation_id: CORR,
    });
  }
  const session = await fix.core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "phone",
    correlation_id: CORR,
  });
  return { principalId: registered.principal.principal_id, token: session.token };
}

async function issue(core: CoreApp, principalId: string, token: string) {
  const response = await core.router.handle({
    method: "POST",
    url: "/v1/sessions",
    headers: { authorization: `Bearer ${token}` },
    body: { principal_id: principalId, channel_type: "telegram" },
  });
  return { status: response.status, body: response.body as Record<string, unknown> };
}

async function sessionsIssued(core: CoreApp): Promise<number> {
  return (await core.audit.entries()).filter((entry) => entry.action === "session.issued").length;
}

describe("B-42a: a service credential does not mint a platform-wide session", () => {
  for (const role of ["platform_admin", "service", "support_agent"] as const) {
    it(`refuses a service issuer a session for a ${role} (403), and writes nothing`, async () => {
      const fix = await fixture();
      const adapter = await principalWith(fix, `adapter-${role}`, ["service"]);
      const target = await principalWith(fix, `target-${role}`, [role]);
      const before = await sessionsIssued(fix.core);
      const refused = await issue(fix.core, target.principalId, adapter.token);
      expect(refused.status).toBe(403);
      expect(JSON.stringify(refused.body)).not.toContain("access_token");
      expect(await sessionsIssued(fix.core)).toBe(before);
    });

    it(`lets a platform_admin issue a session for a ${role} (201)`, async () => {
      const fix = await fixture();
      const target = await principalWith(fix, `admin-target-${role}`, [role]);
      const issued = await issue(fix.core, target.principalId, fix.adminToken);
      expect(issued.status).toBe(201);
    });
  }

  it("refuses when the platform-wide role is in any of the target's memberships", async () => {
    const fix = await fixture();
    const other = await fix.core.organization.create({ name: "Other Org", country_code: "SA", correlation_id: CORR });
    const adapter = await principalWith(fix, "adapter-multi", ["service"]);
    const target = await principalWith(fix, "target-multi", ["org_member"]);
    await fix.core.identity.grantMembership({
      principal_id: target.principalId,
      organization_id: other.organization_id,
      roles: ["platform_admin"],
      correlation_id: CORR,
    });
    expect((await issue(fix.core, target.principalId, adapter.token)).status).toBe(403);
  });

  for (const roles of [[], ["org_member"], ["org_admin"]] as const) {
    it(`still lets a service issue for a principal holding [${roles.join(", ")}] (201)`, async () => {
      const fix = await fixture();
      const adapter = await principalWith(fix, `adapter-ok-${roles.length}`, ["service"]);
      const person = await principalWith(fix, `person-ok-${roles.length}`, roles);
      const issued = await issue(fix.core, person.principalId, adapter.token);
      expect(issued.status).toBe(201);
      const current = await fix.core.router.handle({
        method: "GET",
        url: "/v1/sessions/current",
        headers: { authorization: `Bearer ${issued.body["access_token"] as string}` },
      });
      expect((current.body as { principal_id: string }).principal_id).toBe(person.principalId);
    });
  }

  it("keeps the in-process bootstrap path (no issuer) able to mint any session", async () => {
    const fix = await fixture();
    const target = await principalWith(fix, "bootstrap-target", ["platform_admin"]);
    const minted = await fix.core.identity.issueSession({
      principal_id: target.principalId,
      channel_type: "web",
      correlation_id: CORR,
    });
    expect(minted.token.length).toBeGreaterThan(0);
  });
});
