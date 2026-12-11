/**
 * Provider payments relayed by MOVE PRO (W-7, DEP-CORE-002), on both backends.
 *
 * MOVE PRO owns the payment-provider adapters; CORE owns the ledger. These
 * tests hold CORE to the contract it published for that hand-over
 * (`contracts/events/move.payment.provider_captured.v1.schema.json` and
 * `move.payment.provider_refunded.v1.schema.json`):
 *
 *   1. A capture posts one balanced transaction, provider account debited and
 *      MOVE revenue credited, and a re-delivery — same event or a new event
 *      with the same facts — posts nothing more.
 *   2. A re-send under the same id with different money facts is refused.
 *   3. A refund is the exact reversal, once per refund id, and the refunds of
 *      one payment can never exceed its capture — including two refunds racing
 *      on Postgres, where the deferred trigger is what decides.
 *   4. A refund that overtakes its capture fails, is retried by the inbound
 *      dispatcher, and lands once the capture does.
 *   5. The whole path works from the edge: POST /v1/events by the `wasla-move`
 *      service, then the dispatcher.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { makeEvent, type EventEnvelope } from "../src/platform/eventing/envelope.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { payloadErrors } from "./support/event-schemas.js";

const url = process.env.DATABASE_URL;
const START = new Date("2026-12-11T09:00:00.000Z");

const TABLES = `membership, session, principal, identity_link, identity, organization,
  outbox, inbox, inbound_event, ledger_entry, ledger_transaction, audit_entry`;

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
        // Two transactions open at once in the race test.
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

function captured(paymentId: string, overrides: Record<string, unknown> = {}): EventEnvelope {
  const payload = {
    payment_id: paymentId,
    provider: "moyasar",
    provider_reference: `pay_${paymentId.slice(0, 8)}`,
    amount_minor: 9_900,
    currency: "SAR",
    purpose: "driver_subscription",
    business_reference: `driver_subscription:${paymentId.slice(0, 8)}:2026-12`,
    city_id: "riyadh",
    captured_at: "2026-12-11T08:59:00.000Z",
    ...overrides,
  };
  return makeEvent({
    event_type: "move.payment.provider_captured",
    version: 1,
    producer: "wasla-move",
    occurred_at: START,
    correlation_id: "corr-provider",
    entity_type: "provider_payment",
    entity_id: paymentId,
    payload,
  });
}

function refunded(paymentId: string, amount: number, overrides: Record<string, unknown> = {}): EventEnvelope {
  const payload = {
    refund_id: randomUUID(),
    payment_id: paymentId,
    provider: "moyasar",
    provider_refund_reference: `rfnd_${randomUUID().slice(0, 8)}`,
    amount_minor: amount,
    currency: "SAR",
    reason: "driver cancelled within the cooling-off period",
    refunded_at: "2026-12-11T10:00:00.000Z",
    ...overrides,
  };
  return makeEvent({
    event_type: "move.payment.provider_refunded",
    version: 1,
    producer: "wasla-move",
    occurred_at: START,
    correlation_id: "corr-provider",
    entity_type: "provider_payment",
    entity_id: paymentId,
    payload,
  });
}

/** Net balance of one account over the whole ledger. */
async function balanceOf(store: Persistence, account: string): Promise<number> {
  return (await store.money.transactions())
    .flatMap((transaction) => transaction.entries)
    .filter((entry) => entry.account_reference === account)
    .reduce((sum, entry) => sum + entry.amount_minor, 0);
}

describe("published examples", () => {
  it("are what CORE's normaliser accepts", () => {
    // The fixtures above are the shapes MOVE PRO will send; the published
    // schema must agree with them, or this file tests a private dialect.
    const paymentId = randomUUID();
    expect(payloadErrors("move.payment.provider_captured", captured(paymentId).payload as Record<string, unknown>)).toEqual([]);
    expect(payloadErrors("move.payment.provider_refunded", refunded(paymentId, 1).payload as Record<string, unknown>)).toEqual([]);
  });
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`provider payments on ${backend.name}`, () => {
    let core: CoreApp;
    let store: Persistence;
    let clock: FixedClock;

    beforeEach(async () => {
      ({ core, store, clock } = await backend.make());
    });

    afterAll(async () => {
      await backend.close();
    });

    it("records a capture once, balanced, from provider to MOVE revenue", async () => {
      const paymentId = randomUUID();
      const event = captured(paymentId);
      await core.bus.publish(event);
      await core.bus.publish(event);
      // A new event id carrying the same facts is a producer retry, not a
      // second payment.
      await core.bus.publish(captured(paymentId));

      const history = await store.money.providerTransactions(paymentId);
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({
        kind: "provider_capture",
        business_reference: `provider_capture:${paymentId}`,
        authorization_id: null,
        provider_payment_id: paymentId,
      });
      expect(await balanceOf(store, "provider:moyasar")).toBe(9_900);
      expect(await balanceOf(store, "revenue:move:driver_subscription")).toBe(-9_900);
      const audits = (await store.audit.entries()).filter((entry) => entry.action === "provider_payment.captured");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ entity_type: "provider_payment", entity_id: paymentId });
    });

    it("refuses a re-send under the same payment id with different money facts", async () => {
      const paymentId = randomUUID();
      await core.money.consumeProviderCaptured(captured(paymentId));
      await expect(
        core.money.consumeProviderCaptured(captured(paymentId, { amount_minor: 10_000 })),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        core.money.consumeProviderCaptured(captured(paymentId, { provider: "tap" })),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await store.money.providerTransactions(paymentId)).toHaveLength(1);
    });

    it("posts each refund once as the exact reversal and never beyond the capture", async () => {
      const paymentId = randomUUID();
      await core.money.consumeProviderCaptured(captured(paymentId));
      const first = refunded(paymentId, 4_000);
      await core.money.consumeProviderRefunded(first);
      // Same refund again, as a new event: answered from the ledger.
      await core.money.consumeProviderRefunded({ ...first, event_id: randomUUID() });
      await core.money.consumeProviderRefunded(refunded(paymentId, 5_900));
      expect(await balanceOf(store, "provider:moyasar")).toBe(0);
      expect(await balanceOf(store, "revenue:move:driver_subscription")).toBe(0);

      await expect(core.money.consumeProviderRefunded(refunded(paymentId, 1))).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("exceed the capture of 9900"),
      });
      // A refund id reused with a different amount is a different refund.
      await expect(
        core.money.consumeProviderRefunded({
          ...first,
          event_id: randomUUID(),
          payload: { ...(first.payload as Record<string, unknown>), amount_minor: 3_000 },
        }),
      ).rejects.toMatchObject({ code: "conflict" });
      const refunds = (await store.money.providerTransactions(paymentId)).filter((t) => t.kind === "provider_refund");
      expect(refunds).toHaveLength(2);
    });

    it("refuses a refund whose provider or currency disagrees with the capture", async () => {
      const paymentId = randomUUID();
      await core.money.consumeProviderCaptured(captured(paymentId));
      await expect(
        core.money.consumeProviderRefunded(refunded(paymentId, 100, { provider: "tap" })),
      ).rejects.toMatchObject({ code: "conflict" });
      await expect(
        core.money.consumeProviderRefunded(refunded(paymentId, 100, { currency: "USD" })),
      ).rejects.toMatchObject({ code: "conflict" });
      expect(await store.money.providerTransactions(paymentId)).toHaveLength(1);
    });

    it("refuses malformed payloads at normalisation, before anything is written", async () => {
      const paymentId = randomUUID();
      for (const overrides of [
        { amount_minor: 0 },
        { amount_minor: 1.5 },
        { currency: "sar" },
        { provider: "stripe" },
        { purpose: "tip" },
        { provider_reference: "x".repeat(201) },
        { surprise: true },
      ]) {
        await expect(core.money.consumeProviderCaptured(captured(paymentId, overrides))).rejects.toMatchObject({
          code: "invalid_request",
        });
      }
      expect(await store.money.providerTransactions(paymentId)).toHaveLength(0);
    });

    it("retries a refund that overtook its capture until the capture lands, from the edge", async () => {
      const org = await core.organization.create({ name: "Move Pro", country_code: "SA", correlation_id: "c" });
      const registered = await core.identity.registerIdentity({
        channel_type: "partner_api",
        external_id: "wasla-move-credential",
        display_name: "wasla-move",
        service_name: "wasla-move",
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
      const post = (body: EventEnvelope) =>
        core.router.handle({
          method: "POST",
          url: "/v1/events",
          body,
          headers: { authorization: `Bearer ${token}` },
        });

      const paymentId = randomUUID();
      expect((await post(refunded(paymentId, 900))).status).toBe(202);
      expect(await core.dispatcher.drainOnce()).toMatchObject({ processed: 0, failed: 1, dead: 0 });
      expect(await store.money.providerTransactions(paymentId)).toHaveLength(0);

      expect((await post(captured(paymentId))).status).toBe(202);
      clock.advance(60_000);
      expect(await core.dispatcher.drainOnce()).toMatchObject({ processed: 2, dead: 0 });
      const kinds = (await store.money.providerTransactions(paymentId)).map((t) => t.kind).sort();
      expect(kinds).toEqual(["provider_capture", "provider_refund"]);
      expect(await balanceOf(store, "provider:moyasar")).toBe(9_000);
    });

    it.skipIf(backend.name !== "postgres")("lets only one of two racing refunds past the ceiling", async () => {
      const paymentId = randomUUID();
      await core.money.consumeProviderCaptured(captured(paymentId));
      // Each alone fits; together they exceed the capture. Both read the
      // ledger before either commits, so only the deferred trigger, under its
      // advisory lock, can refuse the second.
      const results = await Promise.allSettled([
        core.money.consumeProviderRefunded(refunded(paymentId, 6_000)),
        core.money.consumeProviderRefunded(refunded(paymentId, 6_000)),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(await balanceOf(store, "provider:moyasar")).toBe(3_900);
    });
  });
}
