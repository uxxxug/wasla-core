/**
 * `tools.execute` and `tools.approve` — the Tool Plane's CORE permissions.
 *
 * The Tool Plane (uxxxug/wasla-tools) runs externally sourced tools in
 * isolated runners. Before every run it asks CORE whether the caller holds
 * `tools.execute`; before accepting a human approval of a `high`/`critical`
 * run it asks for `tools.approve`.
 *
 * Why a separate operation. The published v1 `Permission` enum is closed:
 * `scripts/lib/contract-compat.mjs` classifies an added enum value as breaking
 * (R-3), measured on this branch as C1 failures for `GET /v1/sessions/current`
 * (Market, Trust, Tools, Move Pro's vendored copy) and `POST /v1/access/check`.
 * So the two permissions live in their own `ToolPermission` set, are answered
 * by the additive `POST /v1/tools/access/check`, and must never leak into a
 * v1 principal's `permissions`.
 *
 * Decided here: both exist and are held by `platform_admin` and nothing else.
 * Not decided here: granting them to `service` or `org_admin` (owner decision).
 *
 * No database: memory backend, so this gate runs in both CI jobs.
 */
import { describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";
import {
  ROLE_PERMISSIONS,
  ROLE_TOOL_PERMISSIONS,
  TOOL_PERMISSIONS,
  toolPermissionsForRoles,
  type Role,
} from "../src/modules/identity-access/domain.js";
import { loadContract } from "./support/openapi.js";

const CORR = "tools-permissions";
const START = new Date("2026-06-01T00:00:00.000Z");
const ROLES = Object.keys(ROLE_PERMISSIONS) as Role[];

interface Fixture {
  core: CoreApp;
  organizationId: string;
  otherOrganizationId: string;
}

async function fixture(): Promise<Fixture> {
  const clock = new FixedClock(START);
  const core = createCoreApp({ clock, persistence: memoryPersistence(clock), rateLimit: false });
  const organization = await core.organization.create({ name: "Tools Org", country_code: "SA", correlation_id: CORR });
  const other = await core.organization.create({ name: "Other Org", country_code: "SA", correlation_id: CORR });
  return { core, organizationId: organization.organization_id, otherOrganizationId: other.organization_id };
}

async function tokenFor(fix: Fixture, reference: string, roles: Role[]): Promise<string> {
  const registered = await fix.core.identity.registerIdentity({ channel_type: "phone", external_id: reference, correlation_id: CORR });
  if (roles.length > 0) {
    await fix.core.identity.grantMembership({
      principal_id: registered.principal.principal_id,
      organization_id: fix.organizationId,
      roles,
      correlation_id: CORR,
    });
  }
  const session = await fix.core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "phone",
    correlation_id: CORR,
  });
  return session.token;
}

async function check(core: CoreApp, token: string | undefined, body: unknown) {
  const response = await core.router.handle({
    method: "POST",
    url: "/v1/tools/access/check",
    headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
    body,
  });
  return { status: response.status, body: response.body as { allowed?: boolean; permission?: string } };
}

describe("tool permissions", () => {
  it("are held by exactly platform_admin", () => {
    for (const permission of TOOL_PERMISSIONS) {
      const holders = ROLES.filter((role) => ROLE_TOOL_PERMISSIONS[role].includes(permission));
      expect(holders, permission).toEqual(["platform_admin"]);
    }
    expect(toolPermissionsForRoles(["service"]).size).toBe(0);
    expect(toolPermissionsForRoles(["org_admin", "org_member", "support_agent"]).size).toBe(0);
  });

  it("stay out of the closed v1 Permission enum and out of every role's v1 permissions", () => {
    const document = loadContract().document as unknown as {
      components: { schemas: { Permission: { enum: string[] }; ToolPermission: { enum: string[] } } };
    };
    expect(document.components.schemas.ToolPermission.enum).toEqual([...TOOL_PERMISSIONS]);
    for (const permission of TOOL_PERMISSIONS) {
      expect(document.components.schemas.Permission.enum).not.toContain(permission);
      for (const role of ROLES) expect(ROLE_PERMISSIONS[role] as readonly string[], role).not.toContain(permission);
    }
  });

  it("never appear in GET /v1/sessions/current, even for platform_admin", async () => {
    const fix = await fixture();
    const admin = await tokenFor(fix, "+966500000901", ["platform_admin"]);
    const response = await fix.core.router.handle({
      method: "GET",
      url: "/v1/sessions/current",
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(response.status).toBe(200);
    const permissions = (response.body as { permissions: string[] }).permissions;
    expect(permissions.length).toBeGreaterThan(0);
    for (const permission of permissions) expect(permission.startsWith("tools.")).toBe(false);
  });

  it("answer allowed only for platform_admin over POST /v1/tools/access/check", async () => {
    const fix = await fixture();
    const admin = await tokenFor(fix, "+966500000902", ["platform_admin"]);
    for (const permission of TOOL_PERMISSIONS) {
      const allowed = await check(fix.core, admin, { permission, organization_id: fix.organizationId });
      expect(allowed.status).toBe(200);
      expect(allowed.body).toMatchObject({ allowed: true, permission });
      // A platform administrator is answered for any organization, as `authorize` does.
      const elsewhere = await check(fix.core, admin, { permission, organization_id: fix.otherOrganizationId });
      expect(elsewhere.body.allowed).toBe(true);
    }
    const others: Role[][] = [["org_admin"], ["org_member"], ["support_agent"], ["service"], []];
    for (const [index, roles] of others.entries()) {
      const token = await tokenFor(fix, `+96650000093${index}`, roles);
      for (const permission of TOOL_PERMISSIONS) {
        const refused = await check(fix.core, token, { permission, organization_id: fix.organizationId });
        expect(refused.status, `${roles.join(",")} ${permission}`).toBe(200);
        expect(refused.body.allowed, `${roles.join(",")} ${permission}`).toBe(false);
        const unscoped = await check(fix.core, token, { permission });
        expect(unscoped.body.allowed, `${roles.join(",")} ${permission} unscoped`).toBe(false);
      }
    }
  });

  it("refuses an anonymous caller and an unknown tool permission", async () => {
    const fix = await fixture();
    const anonymous = await check(fix.core, undefined, { permission: "tools.execute" });
    expect(anonymous.status).toBe(401);
    const admin = await tokenFor(fix, "+966500000903", ["platform_admin"]);
    const unknown = await check(fix.core, admin, { permission: "tools.everything" });
    expect(unknown.status).toBe(400);
    // A v1 Permission is not a tool permission: the two sets do not mix.
    const v1 = await check(fix.core, admin, { permission: "identity.read" });
    expect(v1.status).toBe(400);
  });
});
