/**
 * The payment layer (ADR 0029 §7–§8): fail-closed configuration, the Tap and
 * Moyasar adapters against in-process fakes of their APIs (no network, ever),
 * and the gateway's webhook path — verify, dedupe, re-read from the provider,
 * apply, record — on both backends.
 *
 * Keys here are made-up `sk_test_` strings; amounts are TEST FIXTURE values.
 */
import { createHmac } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { ChargeSchedule } from "../src/modules/books/charges.js";
import { FinanceDocumentsService } from "../src/modules/books/documents-service.js";
import type { FinanceBook } from "../src/modules/books/domain.js";
import { FinanceBooksService } from "../src/modules/books/service.js";
import { nonProduction } from "../src/modules/money/policy.js";
import { DISABLED_PAYMENTS, PaymentsConfigError, parsePaymentsConfig } from "../src/modules/payments/config.js";
import { PaymentGateway, adaptersFromConfig } from "../src/modules/payments/gateway.js";
import { MoyasarAdapter } from "../src/modules/payments/moyasar.js";
import { ProviderRefusal, type HttpRequest, type HttpResponse, type HttpTransport } from "../src/modules/payments/provider.js";
import { TapAdapter, tapHashstring } from "../src/modules/payments/tap.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const TABLES = "finance_provider_event, finance_document, finance_journal_line, finance_journal, finance_account";
const TAP_KEY = "sk_test_tapFixtureKey0001";
const MOYASAR_KEY = "sk_test_moyasarFixtureKey01";
const MOYASAR_WEBHOOK = "moyasar-fixture-webhook-secret";

let pool: import("pg").Pool | undefined;

async function codeOf(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (error) {
    if (error instanceof ProviderRefusal) return error.code;
    if (error instanceof PaymentsConfigError) return "config";
    if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
    throw error;
  }
  throw new Error("expected a refusal; it was accepted");
}

describe("payments configuration fails closed", () => {
  it("is disabled when unset, empty or 'disabled'", () => {
    expect(parsePaymentsConfig({}).mode).toBe("disabled");
    expect(parsePaymentsConfig({ WASLA_PAYMENTS_MODE: "" }).mode).toBe("disabled");
    expect(parsePaymentsConfig({ WASLA_PAYMENTS_MODE: "disabled", WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: TAP_KEY }).credentials.size).toBe(0);
  });

  it("refuses production, live and any unknown mode at start-up", async () => {
    for (const mode of ["production", "live", "Sandbox", "on", "true"]) {
      expect(await codeOf(() => parsePaymentsConfig({ WASLA_PAYMENTS_MODE: mode }))).toBe("config");
    }
  });

  it("refuses a live key anywhere, even with payments disabled, without echoing it", () => {
    // Deliberately short: a fixture, not anything shaped like a real key.
    const live = "sk_live_fake";
    for (const env of [
      { WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: live },
      { WASLA_PAYMENTS_MODE: "sandbox", WASLA_PAYMENTS_TRUST_MOYASAR_SECRET_KEY: live },
    ]) {
      let message = "";
      try {
        parsePaymentsConfig(env);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/live key/);
      expect(message).not.toContain(live);
    }
  });

  it("takes only test keys per (book, provider) in sandbox, and needs Moyasar's webhook secret", async () => {
    const config = parsePaymentsConfig({
      WASLA_PAYMENTS_MODE: "sandbox",
      WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: TAP_KEY,
      WASLA_PAYMENTS_MOVE_PRO_MOYASAR_SECRET_KEY: MOYASAR_KEY,
      WASLA_PAYMENTS_MOVE_PRO_MOYASAR_WEBHOOK_SECRET: MOYASAR_WEBHOOK,
    });
    expect([...config.credentials.keys()].sort()).toEqual(["market:tap", "move_pro:moyasar"]);
    expect(
      await codeOf(() => parsePaymentsConfig({ WASLA_PAYMENTS_MODE: "sandbox", WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: "pk_test_publishable" })),
    ).toBe("config");
    expect(
      await codeOf(() => parsePaymentsConfig({ WASLA_PAYMENTS_MODE: "sandbox", WASLA_PAYMENTS_MARKET_MOYASAR_SECRET_KEY: MOYASAR_KEY })),
    ).toBe("config");
  });
});

/** In-process fake of the slice of Tap's and Moyasar's APIs CORE calls. */
class FakeProviders {
  readonly calls: HttpRequest[] = [];
  readonly tapCharges = new Map<string, Record<string, unknown>>();
  readonly tapRefunds = new Map<string, Record<string, unknown>>();
  readonly moyasarPayments = new Map<string, Record<string, unknown>>();
  readonly moyasarInvoices = new Map<string, Record<string, unknown>>();
  private seq = 0;

  readonly transport: HttpTransport = async (request) => {
    this.calls.push(request);
    return this.route(request);
  };

  private route(request: HttpRequest): HttpResponse {
    const body = request.body === undefined ? {} : (JSON.parse(request.body) as Record<string, unknown>);
    const path = request.url.replace(/^https:\/\/api\.(tap\.company\/v2|moyasar\.com\/v1)/, "");
    if (request.url.startsWith("https://api.tap.company/v2")) {
      if (request.headers["authorization"] !== `Bearer ${TAP_KEY}`) return { status: 401, body: {} };
      if (request.method === "POST" && path === "/charges") {
        const id = `chg_TS${++this.seq}`;
        const charge = { id, status: "INITIATED", amount: body["amount"], currency: body["currency"], metadata: body["metadata"], live_mode: false, transaction: { url: `https://tap.test/pay/${id}`, created: "1765616400000" }, reference: { payment: `P${this.seq}` } };
        this.tapCharges.set(id, charge);
        return { status: 200, body: charge };
      }
      if (request.method === "GET" && path.startsWith("/charges/")) {
        const charge = this.tapCharges.get(decodeURIComponent(path.slice(9)));
        return charge ? { status: 200, body: charge } : { status: 404, body: {} };
      }
      if (request.method === "POST" && path === "/refunds") {
        const id = `re_TS${++this.seq}`;
        const refund = { id, charge_id: body["charge_id"], status: "REFUNDED", amount: body["amount"], currency: body["currency"], live_mode: false };
        this.tapRefunds.set(id, refund);
        return { status: 200, body: refund };
      }
      if (request.method === "GET" && path.startsWith("/refunds/")) {
        const refund = this.tapRefunds.get(decodeURIComponent(path.slice(9)));
        return refund ? { status: 200, body: refund } : { status: 404, body: {} };
      }
    }
    if (request.url.startsWith("https://api.moyasar.com/v1")) {
      const basic = `Basic ${Buffer.from(`${MOYASAR_KEY}:`).toString("base64")}`;
      if (request.headers["authorization"] !== basic) return { status: 401, body: {} };
      if (request.method === "POST" && path === "/invoices") {
        const id = `inv_${++this.seq}`;
        const invoice = { id, status: "initiated", amount: body["amount"], currency: body["currency"], metadata: body["metadata"], url: `https://moyasar.test/i/${id}` };
        this.moyasarInvoices.set(id, invoice);
        return { status: 201, body: invoice };
      }
      if (request.method === "GET" && path.startsWith("/invoices/")) {
        const invoice = this.moyasarInvoices.get(path.slice(10));
        return invoice ? { status: 200, body: invoice } : { status: 404, body: {} };
      }
      const refundMatch = /^\/payments\/([^/]+)\/refund$/.exec(path);
      if (request.method === "POST" && refundMatch) {
        const payment = this.moyasarPayments.get(refundMatch[1]!);
        if (!payment) return { status: 404, body: {} };
        payment["refunded"] = Number(payment["refunded"]) + Number(body["amount"]);
        if (payment["refunded"] === payment["amount"]) payment["status"] = "refunded";
        return { status: 200, body: payment };
      }
      if (request.method === "GET" && path.startsWith("/payments/")) {
        const payment = this.moyasarPayments.get(path.slice(10));
        return payment ? { status: 200, body: payment } : { status: 404, body: {} };
      }
    }
    return { status: 404, body: {} };
  }

  /** The customer pays a Tap charge on the hosted page. */
  captureTap(id: string): Record<string, unknown> {
    const charge = this.tapCharges.get(id)!;
    charge["status"] = "CAPTURED";
    return charge;
  }

  /** The customer pays a Moyasar invoice: a payment appears, carrying `invoice_id`. */
  payMoyasar(invoiceId: string): Record<string, unknown> {
    const invoice = this.moyasarInvoices.get(invoiceId)!;
    const id = `pay_${++this.seq}`;
    const payment = { id, status: "paid", amount: invoice["amount"], currency: invoice["currency"], refunded: 0, captured: invoice["amount"], invoice_id: invoiceId, metadata: null };
    this.moyasarPayments.set(id, payment);
    return payment;
  }
}

const tapWebhook = (object: Record<string, unknown>, key = TAP_KEY) => ({
  headers: { hashstring: tapHashstring(object, key) },
  body: JSON.stringify(object),
});

const moyasarWebhook = (id: string, type: string, data: Record<string, unknown>, secret = MOYASAR_WEBHOOK, live = false) =>
  JSON.stringify({ id, type, secret_token: secret, live, data });

describe("Tap webhook signature", () => {
  const charge = {
    id: "chg_TS1",
    amount: 110.5,
    currency: "SAR",
    status: "CAPTURED",
    reference: { gateway: "G1", payment: "P1" },
    transaction: { created: "1765616400000" },
  };

  it("matches the documented hashstring: amount fixed to the currency's decimals", () => {
    const expected = createHmac("sha256", TAP_KEY)
      .update("x_idchg_TS1x_amount110.50x_currencySARx_gateway_referenceG1x_payment_referenceP1x_statusCAPTUREDx_created1765616400000")
      .digest("hex");
    expect(tapHashstring(charge, TAP_KEY)).toBe(expected);
    const kwd = { ...charge, currency: "KWD", amount: "1.2" };
    expect(tapHashstring(kwd, TAP_KEY)).toBe(
      createHmac("sha256", TAP_KEY)
        .update("x_idchg_TS1x_amount1.200x_currencyKWDx_gateway_referenceG1x_payment_referenceP1x_statusCAPTUREDx_created1765616400000")
        .digest("hex"),
    );
  });

  it("refuses a missing, wrong or tampered signature and a live object", async () => {
    const tap = new TapAdapter(TAP_KEY, async () => ({ status: 500, body: null }));
    const signed = tapWebhook(charge);
    expect(tap.verifyWebhook(signed.headers, signed.body).payment_reference).toBe("chg_TS1");
    expect(await codeOf(() => tap.verifyWebhook({}, signed.body))).toBe("invalid_signature");
    expect(await codeOf(() => tap.verifyWebhook(tapWebhook(charge, "sk_test_otherKey0000").headers, signed.body))).toBe("invalid_signature");
    expect(await codeOf(() => tap.verifyWebhook(signed.headers, signed.body.replace("110.5", "1105")))).toBe("invalid_signature");
    const live = tapWebhook({ ...charge, live_mode: true });
    expect(await codeOf(() => tap.verifyWebhook(live.headers, live.body))).toBe("live_object");
    expect(await codeOf(() => tap.verifyWebhook({ hashstring: "x" }, "not json"))).toBe("malformed_webhook");
  });
});

describe("Moyasar webhook secret", () => {
  const moyasar = new MoyasarAdapter(MOYASAR_KEY, MOYASAR_WEBHOOK, async () => ({ status: 500, body: null }));
  it("accepts its own secret_token and refuses another, a missing one and live events", async () => {
    expect(moyasar.verifyWebhook({}, moyasarWebhook("evt_1", "payment_paid", { id: "pay_1" })).payment_reference).toBe("pay_1");
    expect(await codeOf(() => moyasar.verifyWebhook({}, moyasarWebhook("evt_1", "payment_paid", { id: "pay_1" }, "wrong-secret-value-123")))).toBe(
      "invalid_signature",
    );
    expect(await codeOf(() => moyasar.verifyWebhook({}, JSON.stringify({ id: "evt_1", data: { id: "pay_1" } })))).toBe("invalid_signature");
    expect(await codeOf(() => moyasar.verifyWebhook({}, moyasarWebhook("evt_1", "payment_paid", { id: "pay_1" }, MOYASAR_WEBHOOK, true)))).toBe(
      "live_object",
    );
  });
});

const FIXTURE = nonProduction("test-fixture", "test values only; not a WASLA rate");
const schedule = (book: FinanceBook): ChargeSchedule => ({
  schedule_id: `fixture-${book}`,
  book,
  currency: "SAR",
  provenance: FIXTURE,
  discounts: [],
  customer_fees: [],
  tax: null,
  commission: { component_id: "commission", fixed_minor: 0n, rate_bps: 500n, rounding: "half_even", taxable: false },
  payee_fees: [],
});

const backends = [
  { name: "memory", enabled: true, make: async (): Promise<Persistence> => memoryPersistence(new FixedClock(START)) },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make(): Promise<Persistence> {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 8 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      return postgresPersistence(pool as never, new FixedClock(START));
    },
  },
];

afterAll(async () => {
  await pool?.end();
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`payment gateway — ${backend.name}`, () => {
    let store: Persistence;
    let docs: FinanceDocumentsService;
    let fake: FakeProviders;
    let gateway: PaymentGateway;

    beforeEach(async () => {
      store = await backend.make();
      const clock = new FixedClock(START);
      const books = new FinanceBooksService(store.books, store.boundary, clock);
      docs = new FinanceDocumentsService(store.books, books, store.boundary, clock);
      fake = new FakeProviders();
      const config = parsePaymentsConfig({
        WASLA_PAYMENTS_MODE: "sandbox",
        WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: TAP_KEY,
        WASLA_PAYMENTS_MARKET_MOYASAR_SECRET_KEY: MOYASAR_KEY,
        WASLA_PAYMENTS_MARKET_MOYASAR_WEBHOOK_SECRET: MOYASAR_WEBHOOK,
      });
      gateway = new PaymentGateway(config, adaptersFromConfig(config, fake.transport), docs, store.books, store.boundary, clock);
    });

    const issue = async (key: string, book: FinanceBook = "market") =>
      (
        await docs.issueInvoice({
          book,
          idempotency_key: key,
          source_reference: `order:${key}`,
          schedule: schedule(book),
          base_minor: 11_050n,
          mode: "sandbox",
          payee: { payee_reference: "payee-1" },
        })
      ).document;

    it("refuses everything when payments are disabled, and an unconfigured (book, provider)", async () => {
      const off = new PaymentGateway(DISABLED_PAYMENTS, () => undefined, docs, store.books, store.boundary, new FixedClock(START));
      const inv = await issue("off");
      expect(
        await codeOf(() =>
          off.createCheckout({ book: "market", provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://x.test", webhook_url: null }),
        ),
      ).toBe("payments_disabled");
      expect(await codeOf(() => off.handleWebhook("market", "tap", {}, "{}"))).toBe("payments_disabled");
      expect(await codeOf(() => gateway.handleWebhook("trust", "tap", {}, "{}"))).toBe("provider_not_configured");
      expect(fake.calls.length).toBe(0);
    });

    it("Tap: checkout from the invoice, webhook re-read from the API, recorded once", async () => {
      const inv = await issue("t1");
      const checkout = await gateway.createCheckout({
        book: "market",
        provider: "tap",
        invoice_id: inv.document_id,
        idempotency_key: "t1:checkout",
        redirect_url: "https://return.test",
        webhook_url: "https://core.test/hooks/tap",
      });
      const sent = JSON.parse(fake.calls[0]!.body!) as Record<string, unknown>;
      expect(sent["amount"]).toBe("110.50");
      expect(checkout.redirect_url).toContain(checkout.reference);

      // An early INITIATED webhook is recorded as ignored.
      const early = tapWebhook({ ...fake.tapCharges.get(checkout.reference)! });
      expect((await gateway.handleWebhook("market", "tap", early.headers, early.body)).outcome).toBe("ignored");

      const hook = tapWebhook({ ...fake.captureTap(checkout.reference) });
      const first = await gateway.handleWebhook("market", "tap", hook.headers, hook.body);
      expect(first.outcome).toBe("applied");
      expect((await gateway.handleWebhook("market", "tap", hook.headers, hook.body)).outcome).toBe("duplicate");
      const payments = await docs.listDocuments("market", "payment");
      expect(payments.length).toBe(1);
      expect(payments[0]!.amount_minor).toBe(11_050n);
      expect(payments[0]!.provider_reference).toBe(checkout.reference);
    });

    it("Tap: a validly signed webhook with a forged amount cannot change what is recorded", async () => {
      const inv = await issue("t2");
      const checkout = await gateway.createCheckout({ book: "market", provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null });
      fake.captureTap(checkout.reference);
      // Signed with the right key but claiming a different amount: the API is what counts.
      const forged = tapWebhook({ ...fake.tapCharges.get(checkout.reference)!, amount: "1.00", status: "CAPTURED" });
      const outcome = await gateway.handleWebhook("market", "tap", forged.headers, forged.body);
      expect(outcome.outcome).toBe("applied");
      expect((await docs.listDocuments("market", "payment"))[0]!.amount_minor).toBe(11_050n);
    });

    it("Tap: a refund through the gateway calls the provider once per key, and its webhook adds nothing", async () => {
      const inv = await issue("t3");
      const checkout = await gateway.createCheckout({ book: "market", provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null });
      const hook = tapWebhook({ ...fake.captureTap(checkout.reference) });
      await gateway.handleWebhook("market", "tap", hook.headers, hook.body);
      const payment = (await docs.listDocuments("market", "payment"))[0]!;

      const refund = await gateway.refund({ book: "market", payment_id: payment.document_id, amount_minor: 1_050n, reason: "partial", idempotency_key: "rf-1" });
      expect(refund.status).toBe("recorded");
      const again = await gateway.refund({ book: "market", payment_id: payment.document_id, amount_minor: 1_050n, reason: "partial", idempotency_key: "rf-1" });
      expect(again.status === "recorded" && again.replayed).toBe(true);
      expect(fake.calls.filter((c) => c.url.endsWith("/refunds")).length).toBe(1);
      expect(
        await codeOf(() => gateway.refund({ book: "market", payment_id: payment.document_id, amount_minor: 99_999n, reason: "too much", idempotency_key: "rf-2" })),
      ).toBe("exceeds_remaining");
      expect(fake.calls.filter((c) => c.url.endsWith("/refunds")).length).toBe(1);

      const refundObject = [...fake.tapRefunds.values()][0]!;
      const refundHook = tapWebhook({ ...refundObject });
      expect((await gateway.handleWebhook("market", "tap", refundHook.headers, refundHook.body)).outcome).toBe("ignored");
      expect((await docs.listDocuments("market", "refund")).length).toBe(1);
      expect(await docs.remainingOf("market", payment.document_id)).toBe(10_000n);
    });

    it("Moyasar: hosted invoice, payment read back with CORE's metadata, refunds by cumulative total", async () => {
      const inv = await issue("m1");
      const checkout = await gateway.createCheckout({ book: "market", provider: "moyasar", invoice_id: inv.document_id, idempotency_key: "m1:c", redirect_url: "https://r.test", webhook_url: null });
      expect(JSON.parse(fake.calls[0]!.body!)["amount"]).toBe(11_050);
      const payment = fake.payMoyasar(checkout.reference);
      const paid = await gateway.handleWebhook("market", "moyasar", {}, moyasarWebhook("evt_1", "payment_paid", { ...payment, amount: 1 }));
      expect(paid.outcome).toBe("applied");
      expect((await gateway.handleWebhook("market", "moyasar", {}, moyasarWebhook("evt_1", "payment_paid", payment))).outcome).toBe("duplicate");
      const recorded = (await docs.listDocuments("market", "payment"))[0]!;
      expect(recorded.amount_minor).toBe(11_050n);

      // Refunded once through CORE, once on the dashboard: the webhook books only the second.
      await gateway.refund({ book: "market", payment_id: recorded.document_id, amount_minor: 1_000n, reason: "via core", idempotency_key: "mr-1" });
      fake.moyasarPayments.get(payment["id"] as string)!["refunded"] = 3_000;
      const refunded = await gateway.handleWebhook("market", "moyasar", {}, moyasarWebhook("evt_2", "payment_refunded", payment));
      expect(refunded.outcome).toBe("applied");
      const refunds = await docs.listDocuments("market", "refund");
      expect(refunds.map((r) => r.amount_minor).sort()).toEqual([1_000n, 2_000n]);
      expect(await docs.remainingOf("market", recorded.document_id)).toBe(11_050n - 3_000n);
      // Redelivered under a new event id: nothing new to book.
      expect((await gateway.handleWebhook("market", "moyasar", {}, moyasarWebhook("evt_3", "payment_refunded", payment))).outcome).toBe("applied");
      expect((await docs.listDocuments("market", "refund")).length).toBe(2);
    });

    it("ignores a provider payment whose metadata names another book", async () => {
      const inv = await issue("other", "move_pro");
      const checkout = await new TapAdapter(TAP_KEY, fake.transport).createPayment({
        amount_minor: inv.amount_minor,
        currency: "SAR",
        description: "x",
        idempotency_key: "x",
        redirect_url: "https://r.test",
        webhook_url: null,
        metadata: { wasla_invoice_id: inv.document_id, wasla_book: "move_pro" },
      });
      const hook = tapWebhook({ ...fake.captureTap(checkout.reference) });
      const outcome = await gateway.handleWebhook("market", "tap", hook.headers, hook.body);
      expect(outcome.outcome).toBe("ignored");
      expect((await docs.listDocuments("market", "payment")).length).toBe(0);
      expect((await docs.listDocuments("move_pro", "payment")).length).toBe(0);
    });

    it("records each webhook once even when redeliveries race", async () => {
      const inv = await issue("race");
      const checkout = await gateway.createCheckout({ book: "market", provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null });
      const hook = tapWebhook({ ...fake.captureTap(checkout.reference) });
      const outcomes = await Promise.all([0, 1, 2, 3].map(() => gateway.handleWebhook("market", "tap", hook.headers, hook.body)));
      expect(outcomes.filter((o) => o.outcome === "applied").length).toBe(1);
      expect((await docs.listDocuments("market", "payment")).length).toBe(1);
    });
  });
}
