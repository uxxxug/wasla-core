/**
 * Platform operator surfaces need `platform_admin` (audit finding F-AUTHZ-4,
 * 2026-12-16).
 *
 * Measured on `main` @ aa670d7 before the edit, memory backend, through
 * `core.router.handle`: these routes called `requirePrincipal` with no
 * organization, which checks only the union of the caller's roles. An
 * `org_admin` of tenant A registered an attacker endpoint for
 * `core.payment.captured` (201) and renamed country `SA` with currency `USD`
 * (201); an `org_member` of tenant A listed tenant B's notifications (200).
 */
import { describe, expect, it } from "vitest";
import { createCoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";

async function fixture() {
  const clock = new FixedClock(new Date("2026-06-01T00:00:00.000Z"));
  const core = createCoreApp({ clock, persistence: memoryPersistence(clock), rateLimit: false });
  const a = await core.organization.create({ name: "Tenant A", country_code: "SA", correlation_id: "f4" });
  const b = await core.organization.create({ name: "Tenant B", country_code: "SA", correlation_id: "f4" });
  const person = async (ref: string, organization_id: string, role: "org_admin" | "org_member" | "platform_admin") => {
    const { principal } = await core.identity.registerIdentity({ channel_type: "web", external_id: ref, correlation_id: "f4" });
    await core.identity.grantMembership({ principal_id: principal.principal_id, organization_id, roles: [role], correlation_id: "f4" });
    return (await core.identity.issueSession({ principal_id: principal.principal_id, channel_type: "web", correlation_id: "f4" })).token;
  };
  let n = 0;
  const call = async (token: string, method: string, url: string, body?: unknown) =>
    await core.router.handle({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, "idempotency-key": `f4-${++n}` },
      ...(body === undefined ? {} : { body }),
    });
  return {
    core,
    a: a.organization_id,
    b: b.organization_id,
    call,
    orgAdmin: await person("admin-a", a.organization_id, "org_admin"),
    orgMember: await person("member-a", a.organization_id, "org_member"),
    operator: await person("operator", a.organization_id, "platform_admin"),
  };
}

const SUBSCRIPTION = {
  subscriber: "attacker",
  event_type: "core.payment.captured",
  endpoint_url: "https://attacker.example/hook",
  signing_secret: "s".repeat(32),
};

describe("platform operator surfaces (F-AUTHZ-4)", () => {
  it("refuses an org_admin registering an event subscription, and writes none", async () => {
    const f = await fixture();
    expect((await f.call(f.orgAdmin, "POST", "/v1/event-subscriptions", SUBSCRIPTION)).status).toBe(403);
    const listed = await f.call(f.operator, "GET", "/v1/event-subscriptions");
    expect(listed.status).toBe(200);
    expect((listed.body as { count: number }).count).toBe(0);
  });

  it("lets a platform_admin register, list, pause and resume a subscription", async () => {
    const f = await fixture();
    const created = await f.call(f.operator, "POST", "/v1/event-subscriptions", SUBSCRIPTION);
    expect(created.status).toBe(201);
    const id = (created.body as { subscription_id: string }).subscription_id;
    expect((await f.call(f.orgAdmin, "POST", `/v1/event-subscriptions/${id}/deactivate`)).status).toBe(403);
    expect((await f.call(f.operator, "POST", `/v1/event-subscriptions/${id}/deactivate`)).status).toBe(200);
    expect((await f.call(f.orgAdmin, "POST", `/v1/event-subscriptions/${id}/activate`)).status).toBe(403);
    expect((await f.call(f.operator, "POST", `/v1/event-subscriptions/${id}/activate`)).status).toBe(200);
  });

  for (const url of ["/v1/event-subscriptions", "/v1/event-deliveries/undelivered"]) {
    it(`refuses a tenant member and a tenant admin reading ${url}`, async () => {
      const f = await fixture();
      expect((await f.call(f.orgMember, "GET", url)).status).toBe(403);
      expect((await f.call(f.orgAdmin, "GET", url)).status).toBe(403);
      expect((await f.call(f.operator, "GET", url)).status).toBe(200);
    });
  }

  it("refuses an org_admin rewriting the national geography, and leaves it as it was", async () => {
    const f = await fixture();
    const before = await f.call(f.operator, "POST", "/v1/geography/countries", { country_code: "SA", name: "Saudi Arabia", default_currency: "SAR" });
    expect(before.status).toBe(201);
    const hijack = await f.call(f.orgAdmin, "POST", "/v1/geography/countries", { country_code: "SA", name: "Hacked", default_currency: "USD" });
    expect(hijack.status).toBe(403);
    const country = (await f.core.geography.countries()).find((c) => c.country_code === "SA");
    expect(country?.name).toBe("Saudi Arabia");
    expect(country?.default_currency).toBe("SAR");
    for (const [url, body] of [
      ["/v1/geography/regions", { country_code: "SA", code: "X", name: "X" }],
      ["/v1/geography/cities", { region_id: "00000000-0000-4000-8000-000000000000", name: "X", latitude: 21.5, longitude: 39.2 }],
      ["/v1/geography/service-areas", { city_id: "00000000-0000-4000-8000-000000000000", name: "X", radius_metres: 100 }],
    ] as const) {
      expect((await f.call(f.orgAdmin, "POST", url, body)).status).toBe(403);
    }
  });

  it("still lets a tenant member read the geography reference data", async () => {
    const f = await fixture();
    expect((await f.call(f.orgMember, "GET", "/v1/geography/countries")).status).toBe(200);
  });

  it("refuses a tenant member reading another tenant's notification log and recipients", async () => {
    const f = await fixture();
    expect((await f.call(f.orgMember, "GET", `/v1/notifications?organization_id=${f.b}`)).status).toBe(403);
    expect((await f.call(f.orgMember, "GET", `/v1/notification-recipients?organization_id=${f.b}`)).status).toBe(403);
    expect((await f.call(f.orgAdmin, "GET", `/v1/notifications`)).status).toBe(403);
    expect((await f.call(f.operator, "GET", `/v1/notifications?organization_id=${f.b}`)).status).toBe(200);
  });

  it("refuses an org_admin registering a recipient for another tenant or for the whole platform", async () => {
    const f = await fixture();
    const body = (organization_id?: string) => ({
      ...(organization_id === undefined ? {} : { organization_id }),
      event_type: "core.payment.captured",
      identity_id: "00000000-0000-4000-8000-000000000000",
      channel: "web",
      correlation_id: "f4",
    });
    expect((await f.call(f.orgAdmin, "POST", "/v1/notification-recipients", body(f.b))).status).toBe(403);
    expect((await f.call(f.orgAdmin, "POST", "/v1/notification-recipients", body())).status).toBe(403);
  });
});
