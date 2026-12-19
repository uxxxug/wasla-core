/**
 * The finance books, documents and payment layer as the composition root wires
 * them (ADR 0029, directive §6.2), on both backends: through `createCoreApp`
 * and `FinanceAccess`, never by constructing the services by hand.
 *
 * Asserted:
 *   1. The app exposes one authorised surface; the book comes from the
 *      credential, and anything that is not a product's own service credential
 *      is refused. Books never see each other.
 *   2. Payments are disabled by default and production does not exist: every
 *      provider operation answers `unavailable` before any network call, and
 *      the books, documents and reconciliation keep working regardless.
 *   3. Invoices are priced in the deployment's mode, `production` by default,
 *      which refuses an unapproved (non_production) schedule.
 *   4. Idempotency through the surface, including concurrent same-key writes.
 *   5. The refund and failure paths through a provider in sandbox: once per
 *      key, never past the payment, nothing recorded when the provider fails
 *      or answers failed/pending, webhooks verified per (book, provider).
 *   6. `startHttp` refuses live keys and unknown modes before it listens.
 *
 * Keys are made-up `sk_test_` strings; every schedule is a TEST FIXTURE marked
 * `non_production` and is not a WASLA price, fee, commission or tax rate.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import { CoreError } from "../src/platform/errors.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { ChargeSchedule } from "../src/modules/books/charges.js";
import type { FinanceBook } from "../src/modules/books/domain.js";
import type { AuthenticatedPrincipal } from "../src/modules/identity-access/service.js";
import { nonProduction } from "../src/modules/money/policy.js";
import { PaymentsConfigError, parsePaymentsConfig } from "../src/modules/payments/config.js";
import type { HttpRequest, HttpResponse, HttpTransport } from "../src/modules/payments/provider.js";
import { tapHashstring } from "../src/modules/payments/tap.js";
import { startHttp } from "../src/platform/runtime/http.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const TABLES = `finance_provider_event, finance_document, finance_journal_line, finance_journal, finance_account,
  session, membership, principal, identity_link, identity_public_handle, identity, organization`;
const MARKET_TAP_KEY = "sk_test_marketTapFixture01";
const TRUST_TAP_KEY = "sk_test_trustTapFixture001";

let pool: import("pg").Pool | undefined;

interface Backend {
  readonly name: string;
  readonly enabled: boolean;
  make(): Promise<Persistence>;
}

const backends: Backend[] = [
  { name: "memory", enabled: true, make: async () => memoryPersistence(new FixedClock(START)) },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make() {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 12 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      return postgresPersistence(pool as never, new FixedClock(START));
    },
  },
];

afterAll(async () => {
  await pool?.end();
});

const FIXTURE = nonProduction("test-fixture", "test values only; not a WASLA rate");

/** TEST FIXTURE VALUES: 10% tax, 7% commission, no fees or discounts. */
function schedule(book: FinanceBook): ChargeSchedule {
  return {
    schedule_id: `fixture-${book}`,
    book,
    currency: "SAR",
    provenance: FIXTURE,
    discounts: [],
    customer_fees: [],
    tax: { component_id: "tax", country_code: "SA", rate_bps: 1_000n, inclusion: "exclusive", rounding: "half_even", applies_to_platform_charges: false },
    commission: { component_id: "commission", fixed_minor: 0n, rate_bps: 700n, rounding: "half_even", taxable: false },
    payee_fees: [],
  };
}

let minted = 0;

/**
 * A credential CORE actually minted (B-42): registered, granted `roles` in an
 * organization of its own, given a session, authenticated. A hand-built claims
 * object is refused by every gate now, so the fixtures are real ones.
 */
async function principal(
  core: CoreApp,
  service_name: string | null,
  roles: AuthenticatedPrincipal["roles"] = ["service"],
): Promise<AuthenticatedPrincipal> {
  minted += 1;
  const org = await core.organization.create({ name: `finance-${minted}`, country_code: "SA", correlation_id: "finance" });
  const registered = await core.identity.registerIdentity({
    channel_type: "partner_api",
    external_id: `finance-fixture-${service_name ?? "person"}-${minted}`,
    service_name,
    correlation_id: "finance",
  });
  await core.identity.grantMembership({
    principal_id: registered.principal.principal_id,
    organization_id: org.organization_id,
    roles: [...roles],
    correlation_id: "finance",
  });
  const { token } = await core.identity.issueSession({
    principal_id: registered.principal.principal_id,
    channel_type: "partner_api",
    correlation_id: "finance",
  });
  return core.identity.authenticate(token);
}

let MARKET: AuthenticatedPrincipal;
let MOVE: AuthenticatedPrincipal;
let TRUST: AuthenticatedPrincipal;

/** `code:reason` of a CoreError, so a test reads the HTTP vocabulary and the domain reason together. */
async function refusal(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    if (error instanceof CoreError) {
      const reason = (error.details as Record<string, unknown> | undefined)?.["reason"];
      return reason === undefined ? error.code : `${error.code}:${String(reason)}`;
    }
    throw error;
  }
  throw new Error("expected a refusal; it was accepted");
}

/** A minimal in-process Tap: create/retrieve charges, create/retrieve refunds. Never the network. */
class FakeTap {
  readonly calls: HttpRequest[] = [];
  readonly charges = new Map<string, Record<string, unknown>>();
  refundStatus = "REFUNDED";
  failNext = false;
  private seq = 0;

  readonly transport: HttpTransport = async (request) => {
    this.calls.push(request);
    if (this.failNext) {
      this.failNext = false;
      return { status: 502, body: {} };
    }
    return this.route(request);
  };

  private route(request: HttpRequest): HttpResponse {
    const auth = request.headers["authorization"];
    if (auth !== `Bearer ${MARKET_TAP_KEY}` && auth !== `Bearer ${TRUST_TAP_KEY}`) return { status: 401, body: {} };
    const body = request.body === undefined ? {} : (JSON.parse(request.body) as Record<string, unknown>);
    const path = request.url.replace("https://api.tap.company/v2", "");
    if (request.method === "POST" && path === "/charges") {
      const id = `chg_F${++this.seq}`;
      const charge = { id, status: "INITIATED", amount: body["amount"], currency: body["currency"], metadata: body["metadata"], live_mode: false, transaction: { url: `https://tap.test/${id}`, created: "1765616400000" }, reference: { payment: `P${this.seq}` } };
      this.charges.set(id, charge);
      return { status: 200, body: charge };
    }
    if (request.method === "GET" && path.startsWith("/charges/")) {
      const charge = this.charges.get(decodeURIComponent(path.slice(9)));
      return charge ? { status: 200, body: charge } : { status: 404, body: {} };
    }
    if (request.method === "POST" && path === "/refunds") {
      const id = `re_F${++this.seq}`;
      return { status: 200, body: { id, charge_id: body["charge_id"], status: this.refundStatus, amount: body["amount"], currency: body["currency"], live_mode: false } };
    }
    return { status: 404, body: {} };
  }

  capture(id: string): Record<string, unknown> {
    const charge = this.charges.get(id)!;
    charge["status"] = "CAPTURED";
    return charge;
  }
}

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`finance through the composition root — ${backend.name}`, () => {
    let store: Persistence;

    const app = (options: Partial<Parameters<typeof createCoreApp>[0]> = {}): CoreApp =>
      createCoreApp({ clock: new FixedClock(START), persistence: store, rateLimit: false, ...options });

    beforeEach(async () => {
      store = await backend.make();
      const issuer = app();
      MARKET = await principal(issuer, "wasla-market");
      MOVE = await principal(issuer, "wasla-move");
      TRUST = await principal(issuer, "wasla-trust");
    });

    const invoiceInput = (key: string, book: FinanceBook = "market") => ({
      idempotency_key: key,
      source_reference: `order:${key}`,
      schedule: schedule(book),
      base_minor: 10_000n,
      payee: { payee_reference: "payee-1" },
    });

    it("wires one surface, payments disabled by default, and no production mode", async () => {
      const core = app();
      expect(core.finance).toBeDefined();
      expect(core.finance.paymentsMode).toBe("disabled");
      expect(core.finance.chargeMode).toBe("production");
      expect(await core.finance.paymentsStatus(MARKET)).toEqual({
        book: "market",
        mode: "disabled",
        production_enabled: false,
        providers: { tap: { configured: false }, moyasar: { configured: false } },
      });
      expect((await core.finance.paymentsStatus(MOVE)).book).toBe("move_pro");
      expect((await core.finance.paymentsStatus(TRUST)).book).toBe("trust");
    });

    it("derives the book from the credential and refuses anything else", async () => {
      const core = app({ chargeMode: "sandbox" });
      // Market's own credential, once its `service` membership is revoked and it
      // holds `platform_admin` instead: the name alone is not the product.
      const [marketMembership] = await core.identity.membershipsOf(MARKET.principal_id);
      await core.identity.revokeMembership({ membership_id: marketMembership!.membership_id, correlation_id: "finance" });
      const marketAsAdmin = await principal(core, null, ["platform_admin"]).then(async (admin) => {
        const org = await core.organization.create({ name: "market-admin", country_code: "SA", correlation_id: "finance" });
        await core.identity.grantMembership({
          principal_id: MARKET.principal_id,
          organization_id: org.organization_id,
          roles: ["platform_admin"],
          correlation_id: "finance",
          granted_by: admin.principal_id,
        });
        const { token } = await core.identity.issueSession({
          principal_id: MARKET.principal_id,
          channel_type: "partner_api",
          correlation_id: "finance",
        });
        return core.identity.authenticate(token);
      });
      for (const actor of [
        await principal(core, null, ["platform_admin"]),
        await principal(core, null, ["org_admin"]),
        marketAsAdmin,
        await principal(core, "wasla-tools"),
        await principal(core, null),
      ]) {
        await expect(core.finance.bookOf(actor)).rejects.toThrow(CoreError);
        expect(await refusal(() => core.finance.listDocuments(actor))).toBe("forbidden");
        expect(await refusal(() => core.finance.issueInvoice(actor, invoiceInput("x")))).toBe("forbidden");
        expect(await refusal(() => core.finance.reconcile(actor, "tap", []))).toBe("forbidden");
      }
      // The old credential of Market, minted before the revocation, is stale:
      // refused as unauthenticated rather than read for its old book.
      await expect(core.finance.bookOf(MARKET)).rejects.toThrow(CoreError);
      expect(await refusal(() => core.finance.listDocuments(MARKET))).toBe("unauthenticated");
      expect(await refusal(() => core.finance.issueInvoice(MARKET, invoiceInput("x")))).toBe("unauthenticated");
      expect(await core.financeDocuments.listDocuments("market")).toEqual([]);
    });

    it("keeps books apart: another product's document is not found, not forbidden", async () => {
      const core = app({ chargeMode: "sandbox" });
      const { document: inv } = await core.finance.issueInvoice(MARKET, invoiceInput("m1"));
      expect(inv.book).toBe("market");
      expect((await core.finance.getDocument(MARKET, inv.document_id)).document_id).toBe(inv.document_id);
      expect(await refusal(() => core.finance.getDocument(MOVE, inv.document_id))).toBe("not_found");
      expect(await refusal(() => core.finance.getDocument(TRUST, inv.document_id))).toBe("not_found");
      expect(await refusal(() =>
        core.finance.recordPayment(MOVE, { idempotency_key: "steal", invoice_id: inv.document_id, amount_minor: inv.amount_minor, currency: "SAR" }),
      )).toMatch(/^not_found/);
      // A Move Pro schedule cannot be invoiced from Market's credential either.
      expect(await refusal(() => core.finance.issueInvoice(MARKET, invoiceInput("cross", "move_pro")))).toBe("not_found:document_in_other_book");
      expect(await core.finance.listDocuments(MOVE)).toEqual([]);
      expect(await core.finance.trialBalance(MOVE)).toEqual([]);
    });

    it("prices invoices in production by default, which refuses an unapproved schedule", async () => {
      const core = app();
      expect(await refusal(() => core.finance.issueInvoice(MARKET, invoiceInput("prod")))).toBe("forbidden:unapproved_in_production");
      expect(await core.financeDocuments.listDocuments("market")).toEqual([]);
    });

    it("degrades gracefully: with payments disabled, documents, reads and reconciliation work; provider operations answer 503", async () => {
      const core = app({ chargeMode: "sandbox" });
      const { document: inv } = await core.finance.issueInvoice(MARKET, invoiceInput("d1"));
      const { document: pay } = await core.finance.recordPayment(MARKET, {
        idempotency_key: "d1:pay",
        invoice_id: inv.document_id,
        amount_minor: inv.amount_minor,
        currency: "SAR",
      });
      const { document: refund } = await core.finance.recordRefund(MARKET, { idempotency_key: "d1:r", payment_id: pay.document_id, amount_minor: 500n, reason: "x" });
      expect(refund.kind).toBe("refund");
      for (const tb of await core.finance.trialBalance(MARKET)) expect(tb.total_minor).toBe(0n);
      expect((await core.finance.verifyChain(MARKET)).ok).toBe(true);
      expect((await core.finance.reconcile(MARKET, "tap", [])).balanced).toBe(true);

      expect(await refusal(() =>
        core.finance.createCheckout(MARKET, { provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null }),
      )).toBe("unavailable:payments_disabled");
      expect(await refusal(() => core.finance.handleWebhook("market", "tap", {}, "{}"))).toBe("unavailable:payments_disabled");
      expect(await refusal(() => core.finance.handleWebhook("bank", "tap", {}, "{}"))).toBe("not_found");
      expect(await refusal(() => core.finance.handleWebhook("market", "paypal", {}, "{}"))).toBe("not_found");
    });

    it("is idempotent through the surface, including concurrent writes under one key", async () => {
      const core = app({ chargeMode: "sandbox" });
      const results = await Promise.all(Array.from({ length: 6 }, () => core.finance.issueInvoice(MARKET, invoiceInput("same"))));
      expect(new Set(results.map((r) => r.document.document_id)).size).toBe(1);
      expect(results.filter((r) => !r.replayed)).toHaveLength(1);
      const inv = results[0]!.document;
      const pays = await Promise.all(
        Array.from({ length: 6 }, () =>
          core.finance.recordPayment(MARKET, { idempotency_key: "same:pay", invoice_id: inv.document_id, amount_minor: inv.amount_minor, currency: "SAR" }),
        ),
      );
      expect(new Set(pays.map((r) => r.document.document_id)).size).toBe(1);
      expect(await refusal(() =>
        core.finance.recordPayment(MARKET, { idempotency_key: "same:pay", invoice_id: inv.document_id, amount_minor: inv.amount_minor - 1n, currency: "SAR" }),
      )).toBe("conflict:idempotency_conflict");
      // A second payment of the invoice under a new key is a conflict, not a second capture.
      expect(await refusal(() =>
        core.finance.recordPayment(MARKET, { idempotency_key: "other:pay", invoice_id: inv.document_id, amount_minor: inv.amount_minor, currency: "SAR" }),
      )).toBe("conflict:already_paid");
      expect(await core.financeDocuments.listDocuments("market")).toHaveLength(2);
      for (const tb of await core.finance.trialBalance(MARKET)) expect(tb.total_minor).toBe(0n);
    });

    describe("sandbox provider paths", () => {
      let fake: FakeTap;
      let core: CoreApp;

      beforeEach(() => {
        fake = new FakeTap();
        core = app({
          chargeMode: "sandbox",
          payments: parsePaymentsConfig({
            WASLA_PAYMENTS_MODE: "sandbox",
            WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: MARKET_TAP_KEY,
            WASLA_PAYMENTS_TRUST_TAP_SECRET_KEY: TRUST_TAP_KEY,
          }),
          paymentsTransport: fake.transport,
        });
      });

      /** Invoice → checkout → the customer pays → verified webhook → payment recorded. */
      const paidThroughTap = async (key: string) => {
        const { document: inv } = await core.finance.issueInvoice(MARKET, invoiceInput(key));
        const checkout = await core.finance.createCheckout(MARKET, {
          provider: "tap",
          invoice_id: inv.document_id,
          idempotency_key: `${key}:checkout`,
          redirect_url: "https://return.test",
          webhook_url: null,
        });
        const charge = fake.capture(checkout.reference);
        const outcome = await core.finance.handleWebhook("market", "tap", { hashstring: tapHashstring(charge, MARKET_TAP_KEY) }, JSON.stringify(charge));
        expect(outcome.outcome).toBe("applied");
        const payment = (await core.finance.listDocuments(MARKET, "payment")).find((d) => d.provider_reference === checkout.reference)!;
        return { inv, payment, charge };
      };

      it("reports configuration per book without a key, and refuses an unconfigured book before any call", async () => {
        expect((await core.finance.paymentsStatus(MARKET)).providers).toEqual({ tap: { configured: true }, moyasar: { configured: false } });
        expect((await core.finance.paymentsStatus(MOVE)).providers.tap.configured).toBe(false);
        expect(JSON.stringify(await core.finance.paymentsStatus(MARKET))).not.toContain("sk_test");
        const { document: inv } = await core.finance.issueInvoice(MOVE, invoiceInput("mv", "move_pro"));
        expect(await refusal(() =>
          core.finance.createCheckout(MOVE, { provider: "tap", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null }),
        )).toBe("unavailable:provider_not_configured");
        expect(await refusal(() =>
          core.finance.createCheckout(MARKET, { provider: "moyasar", invoice_id: inv.document_id, idempotency_key: "c", redirect_url: "https://r.test", webhook_url: null }),
        )).toBe("unavailable:provider_not_configured");
        expect(fake.calls).toHaveLength(0);
      });

      it("applies a verified webhook once; a replay is a duplicate; a forged or other-book signature is refused", async () => {
        const { charge, payment } = await paidThroughTap("w1");
        expect(payment.amount_minor).toBeGreaterThan(0n);
        const signed = { hashstring: tapHashstring(charge, MARKET_TAP_KEY) };
        expect((await core.finance.handleWebhook("market", "tap", signed, JSON.stringify(charge))).outcome).toBe("duplicate");
        expect(await refusal(() => core.finance.handleWebhook("market", "tap", { hashstring: "0".repeat(64) }, JSON.stringify(charge)))).toBe("unauthenticated");
        // Signed with Market's secret, delivered to Trust's endpoint: Trust's secret does not verify it.
        expect(await refusal(() => core.finance.handleWebhook("trust", "tap", signed, JSON.stringify(charge)))).toBe("unauthenticated");
        expect(await core.financeDocuments.listDocuments("trust")).toEqual([]);
        expect(await core.finance.listDocuments(MARKET, "payment")).toHaveLength(1);
      });

      it("refunds through the provider once per key and never past the payment", async () => {
        const { payment } = await paidThroughTap("r1");
        const first = await core.finance.refundThroughProvider(MARKET, { idempotency_key: "r1:refund", payment_id: payment.document_id, amount_minor: 1_000n, reason: "customer request" });
        expect(first.status).toBe("recorded");
        const callsAfterFirst = fake.calls.length;
        const again = await core.finance.refundThroughProvider(MARKET, { idempotency_key: "r1:refund", payment_id: payment.document_id, amount_minor: 1_000n, reason: "customer request" });
        expect(again).toMatchObject({ status: "recorded", replayed: true });
        expect(fake.calls.length).toBe(callsAfterFirst);
        expect(await refusal(() =>
          core.finance.refundThroughProvider(MARKET, { idempotency_key: "r1:refund", payment_id: payment.document_id, amount_minor: 999n, reason: "customer request" }),
        )).toBe("conflict:idempotency_conflict");
        // Past what is left: refused before the provider is asked to move money.
        expect(await refusal(() =>
          core.finance.refundThroughProvider(MARKET, { idempotency_key: "r1:over", payment_id: payment.document_id, amount_minor: payment.amount_minor, reason: "x" }),
        )).toBe("conflict:exceeds_remaining");
        expect(fake.calls.length).toBe(callsAfterFirst);
        // A provider payment cannot be refunded "by hand": that would book money the provider never returned.
        expect(await refusal(() =>
          core.finance.recordRefund(MARKET, { idempotency_key: "r1:hand", payment_id: payment.document_id, amount_minor: 1n, reason: "x" }),
        )).toBe("invalid_request:provider_payment");
        // Another product cannot refund it at all.
        expect(await refusal(() =>
          core.finance.refundThroughProvider(TRUST, { idempotency_key: "t:refund", payment_id: payment.document_id, amount_minor: 1n, reason: "x" }),
        )).toBe("not_found:unknown_document");
        const refunds = await core.finance.listDocuments(MARKET, "refund");
        expect(refunds).toHaveLength(1);
        const recon = await core.finance.reconcile(MARKET, "tap", [
          { provider_reference: payment.provider_reference!, kind: "payment", amount_minor: payment.amount_minor, currency: "SAR" },
          { provider_reference: refunds[0]!.provider_reference!, kind: "refund", amount_minor: 1_000n, currency: "SAR" },
        ]);
        expect(recon.balanced).toBe(true);
        for (const tb of await core.finance.trialBalance(MARKET)) expect(tb.total_minor).toBe(0n);
      });

      it("records nothing when the provider fails, or answers a refund as failed or pending", async () => {
        const { payment } = await paidThroughTap("f1");
        const before = await core.finance.trialBalance(MARKET);
        fake.failNext = true;
        expect(await refusal(() =>
          core.finance.refundThroughProvider(MARKET, { idempotency_key: "f1:a", payment_id: payment.document_id, amount_minor: 100n, reason: "x" }),
        )).toBe("unavailable:provider_error");
        fake.refundStatus = "FAILED";
        expect(await core.finance.refundThroughProvider(MARKET, { idempotency_key: "f1:b", payment_id: payment.document_id, amount_minor: 100n, reason: "x" })).toMatchObject({ status: "failed" });
        fake.refundStatus = "PENDING";
        expect(await core.finance.refundThroughProvider(MARKET, { idempotency_key: "f1:c", payment_id: payment.document_id, amount_minor: 100n, reason: "x" })).toMatchObject({ status: "pending" });
        expect(await core.finance.listDocuments(MARKET, "refund")).toEqual([]);
        expect(await core.finance.trialBalance(MARKET)).toEqual(before);
        expect(await core.financeDocuments.remainingOf("market", payment.document_id)).toBe(payment.amount_minor);
        // A checkout the provider fails to create is a 503 and records nothing either.
        const { document: inv } = await core.finance.issueInvoice(MARKET, invoiceInput("f2"));
        fake.failNext = true;
        expect(await refusal(() =>
          core.finance.createCheckout(MARKET, { provider: "tap", invoice_id: inv.document_id, idempotency_key: "f2:c", redirect_url: "https://r.test", webhook_url: null }),
        )).toBe("unavailable:provider_error");
        expect(await core.finance.listDocuments(MARKET, "payment")).toHaveLength(1);
      });
    });
  });
}

describe("start-up refuses unsafe payment configuration before listening", () => {
  const refusedWith = async (env: NodeJS.ProcessEnv): Promise<string> => {
    try {
      const running = await startHttp({ PORT: "0", ...env });
      await running.close();
    } catch (error) {
      return error instanceof PaymentsConfigError ? "config" : `other:${String(error)}`;
    }
    return "started";
  };

  it("refuses production, unknown modes and any live key; starts disabled when unset", async () => {
    expect(await refusedWith({ WASLA_PAYMENTS_MODE: "production" })).toBe("config");
    expect(await refusedWith({ WASLA_PAYMENTS_MODE: "live" })).toBe("config");
    expect(await refusedWith({ WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: "sk_live_fake" })).toBe("config");
    expect(await refusedWith({ WASLA_PAYMENTS_MODE: "sandbox", WASLA_PAYMENTS_MARKET_TAP_SECRET_KEY: "sk_live_fake" })).toBe("config");
    expect(await refusedWith({})).toBe("started");
  });
});
