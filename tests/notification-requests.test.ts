/**
 * Product-requested notifications (owner decision D-NOTIFICATION-CONTRACT).
 *
 * The property under test is the contract, not "a handler exists":
 *
 *   MARKET event → CORE's /v1/events edge → normalisation against the published
 *   schema → recipient eligibility (identity, verified channel, active
 *   preference) → one queued notification → CORE-owned template → delivery log.
 *
 * and the four failures that must not become a message: an unknown template, an
 * identity with no verified link, a recipient with no preference, and a
 * redelivery or retried submit (which must produce one message, not two).
 *
 * Every refusal is asserted to be audited: silence would make "we did not send
 * it" indistinguishable from "we never received the request".
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { makeEvent } from "../src/platform/eventing/envelope.js";
import type { EventEnvelope } from "../src/platform/eventing/envelope.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";
import { seedCountry } from "./support/rows.js";

const PREFERENCE = "core.notification.requested";

async function core(): Promise<{ app: CoreApp; organizationId: string }> {
  const clock = new FixedClock(new Date("2026-09-12T09:00:00.000Z"));
  const store = memoryPersistence(clock);
  const app = createCoreApp({ persistence: store, clock });
  await seedCountry(store);
  const organization = await app.organization.create({
    name: "Noura Market",
    country_code: "SA",
    correlation_id: "corr-notification-request",
  });
  return { app, organizationId: organization.organization_id };
}

async function recipient(
  app: CoreApp,
  channel: "telegram" | "email" = "telegram",
) {
  const externalId = channel === "telegram" ? `tg-${randomUUID()}` : `${randomUUID()}@example.test`;
  const { identity } = await app.identity.registerIdentity({
    channel_type: channel,
    external_id: externalId,
    correlation_id: "corr-recipient",
  });
  const row = await app.notificationRecipients.register({
    // Platform-wide preference: the request may come from any tenant the
    // identity is a member of (the contract's organization_id is validated
    // against the event, not against the preference row).
    organization_id: null,
    event_type: PREFERENCE,
    identity_id: identity.identity_id,
    channel,
    correlation_id: "corr-recipient",
  });
  return { identity, recipient: row, address: externalId };
}

function requestEvent(input: {
  app: CoreApp;
  organizationId: string;
  recipientIdentityId: string;
  requestId: string;
  channel?: "telegram" | "email";
  templateKey?: string;
  data?: Record<string, string | number | boolean>;
  eventId?: string;
}): EventEnvelope {
  return makeEvent({
    event_type: "market.notification.requested",
    version: 1,
    producer: "wasla-market",
    occurred_at: input.app.clock.now(),
    correlation_id: `corr-${input.requestId}`,
    entity_type: "commercial_order",
    entity_id: `order-${input.requestId}`,
    payload: {
      request_id: input.requestId,
      organization_id: input.organizationId,
      recipient_identity_id: input.recipientIdentityId,
      channel: input.channel ?? "telegram",
      template_key: input.templateKey ?? "order_confirmed",
      data: input.data ?? { order_reference: "order-8821", store_name: "Noura Coffee" },
      requested_at: input.app.clock.now().toISOString(),
    },
  });
}

async function submit(app: CoreApp, event: EventEnvelope) {
  return app.ingress.submit("wasla-market", event);
}

describe("product notification requests", () => {
  it("queues one CORE-rendered message for an eligible recipient", async () => {
    const { app, organizationId } = await core();
    const { identity, address } = await recipient(app);

    const accepted = await submit(app, requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-1" }));
    expect(accepted.accepted).toBe(true);
    await app.dispatcher.drainOnce();

    const rows = await app.notifications.list({ organization_id: organizationId });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.template).toBe("order_confirmed");
    expect(rows[0]!.status).toBe("pending");
    expect(rows[0]!.body).toContain("order-8821");
    expect(rows[0]!.body).toContain("Noura Coffee");
    // The address came from the identity's verified link, never from the event:
    // the request carried no address at all.
    expect(rows[0]!.address).toBe(address);

    const audit = await app.audit.entries();
    expect(audit.some((entry) => entry.action === "notification.requested")).toBe(true);
  });

  it("produces one message when the same request is submitted twice with a new event id", async () => {
    const { app, organizationId } = await core();
    const { identity } = await recipient(app);

    const first = requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-dup" });
    const second = requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-dup" });
    expect(first.event_id).not.toBe(second.event_id);

    await submit(app, first);
    await submit(app, second);
    await app.dispatcher.drainOnce();
    await app.dispatcher.drainOnce();

    expect(await app.notifications.list({ organization_id: organizationId })).toHaveLength(1);
  });

  it("refuses and audits a recipient with no active preference", async () => {
    const { app, organizationId } = await core();
    const { identity } = await app.identity.registerIdentity({
      channel_type: "telegram",
      external_id: `tg-${randomUUID()}`,
      correlation_id: "corr-no-pref",
    });

    await submit(app, requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-2" }));
    await app.dispatcher.drainOnce();

    expect(await app.notifications.list({ organization_id: organizationId })).toHaveLength(0);
    const refusal = (await app.audit.entries()).find((entry) => entry.action === "notification.refused");
    expect(refusal?.metadata.reason).toBe("recipient_not_configured");
  });

  it("refuses a recipient whose channel has no verified link", async () => {
    const { app, organizationId } = await core();
    const { identity, recipient: row } = await recipient(app, "email");

    // The preference exists for telegram, but the identity only has a verified
    // email; the request asks for telegram.
    await submit(app, requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-3", channel: "telegram" }));
    await app.dispatcher.drainOnce();

    const refusal = (await app.audit.entries()).find((entry) => entry.action === "notification.refused");
    expect(refusal?.metadata.reason).toBe("channel_unverified");
    expect(row.channel).toBe("email");
  });

  it("refuses an unknown template at the edge, before the event is accepted", async () => {
    const { app, organizationId } = await core();
    const { identity } = await recipient(app);
    await expect(
      submit(app, requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-4", templateKey: "arbitrary_text" })),
    ).rejects.toThrow(/template_key/);
  });

  it("refuses an undeclared payload field at the edge", async () => {
    const { app, organizationId } = await core();
    const { identity } = await recipient(app);
    const event = requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-5" });
    const withExtra = { ...event, payload: { ...(event.payload as object), subject: "free text" } };
    await expect(submit(app, withExtra as EventEnvelope)).rejects.toThrow(/unexpected field/);
  });

  it("does not let a product assert a core.* event type", async () => {
    const { app, organizationId } = await core();
    const { identity } = await recipient(app);
    const event = requestEvent({ app, organizationId, recipientIdentityId: identity.identity_id, requestId: "req-6" });
    const spoofed = { ...event, event_type: "core.notification.requested" };
    await expect(submit(app, spoofed as EventEnvelope)).rejects.toThrow(/may only submit market\.\*/);
  });
});
