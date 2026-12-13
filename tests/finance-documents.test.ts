/**
 * Finance documents (migration 0032, ADR 0029 §5–§8), on both backends.
 *
 * Asserted: an invoice moves no money and a payment posts the capture of its
 * stored breakdown; refunds unwind in proportion and never past the payment,
 * including when they race; disputes park money and resolve once, won or
 * lost; settlements and payouts post; reconciliation names every difference;
 * books never see each other's documents; every write replays its own key and
 * refuses another request under it; and the database refuses the same things
 * when the service is bypassed.
 *
 * Every schedule here is a TEST FIXTURE marked `non_production`; none is a
 * WASLA price, fee, commission or tax rate.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import type { ChargeSchedule } from "../src/modules/books/charges.js";
import { DocumentRefusal, type FinanceDocument } from "../src/modules/books/documents.js";
import { FinanceDocumentsService } from "../src/modules/books/documents-service.js";
import type { FinanceBook } from "../src/modules/books/domain.js";
import { FinanceBooksService } from "../src/modules/books/service.js";
import { nonProduction } from "../src/modules/money/policy.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const TABLES =
  "finance_provider_event, finance_document, finance_journal_line, finance_journal, finance_account";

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

/** TEST FIXTURE VALUES: 10% VAT-like tax on everything, 7% commission, a 1.5% service fee. */
function schedule(book: FinanceBook = "market", overrides: Partial<ChargeSchedule> = {}): ChargeSchedule {
  return {
    schedule_id: `fixture-${book}-sale`,
    book,
    currency: "SAR",
    provenance: FIXTURE,
    discounts: [{ component_id: "coupon", funded_by: "platform", fixed_minor: 100n, rate_bps: 0n, rounding: "half_even" }],
    customer_fees: [{ component_id: "service-fee", fixed_minor: 0n, rate_bps: 150n, rounding: "half_even", taxable: true }],
    tax: {
      component_id: "tax",
      country_code: "SA",
      rate_bps: 1_000n,
      inclusion: "exclusive",
      rounding: "half_even",
      applies_to_platform_charges: false,
    },
    commission: { component_id: "commission", fixed_minor: 0n, rate_bps: 700n, rounding: "half_even", taxable: false },
    payee_fees: [],
    ...overrides,
  };
}

async function refusalOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    if (error instanceof DocumentRefusal) return error.code;
    if (error instanceof Error && "code" in error && typeof error.code === "string") return error.code;
    throw error;
  }
  throw new Error("expected a refusal; the request was accepted");
}

async function errorOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected an error; the write was accepted");
}

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`finance documents — ${backend.name}`, () => {
    let store: Persistence;
    let books: FinanceBooksService;
    let docs: FinanceDocumentsService;

    beforeEach(async () => {
      store = await backend.make();
      const clock = new FixedClock(START);
      books = new FinanceBooksService(store.books, store.boundary, clock);
      docs = new FinanceDocumentsService(store.books, books, store.boundary, clock);
    });

    const balances = async (book: FinanceBook = "market"): Promise<Record<string, bigint>> => {
      const out: Record<string, bigint> = {};
      for (const tb of await books.trialBalance(book)) {
        expect(tb.total_minor).toBe(0n);
        for (const { account, balance_minor } of tb.accounts) out[account.code] = balance_minor;
      }
      return out;
    };

    const invoice = (key = "inv-1", base = 10_000n, book: FinanceBook = "market") =>
      docs.issueInvoice({
        book,
        idempotency_key: key,
        source_reference: `order:${key}`,
        schedule: schedule(book),
        base_minor: base,
        mode: "sandbox",
        payee: { payee_reference: "payee-1" },
      });

    const paid = async (key = "inv-1", base = 10_000n, book: FinanceBook = "market"): Promise<FinanceDocument> => {
      const { document: inv } = await invoice(key, base, book);
      const { document } = await docs.recordPayment({
        book,
        idempotency_key: `${key}:paid`,
        invoice_id: inv.document_id,
        amount_minor: inv.amount_minor,
        currency: inv.currency,
        provider: { provider: "tap", provider_reference: `chg_${key}` },
      });
      return document;
    };

    it("issues an invoice that moves no money and pays it with one balanced capture", async () => {
      const { document: inv } = await invoice();
      expect(inv.kind).toBe("invoice");
      expect(inv.journal_id).toBeNull();
      expect(await books.trialBalance("market")).toEqual([]);
      // base 10000 − 100 coupon = 9900; fee 1.5% = 148 (half-even of 148.5); tax 10% of 9900+148 = 1005 (half-even of 1004.8).
      expect(inv.amount_minor).toBe(9_900n + 148n + 1_005n);

      const { document: payment } = await docs.recordPayment({
        book: "market",
        idempotency_key: "pay-1",
        invoice_id: inv.document_id,
        amount_minor: inv.amount_minor,
        currency: "SAR",
        provider: null,
      });
      expect(payment.related_document_id).toBe(inv.document_id);
      const b = await balances();
      expect(b["clearing"]).toBe(inv.amount_minor);
      expect(b["discounts"]).toBe(100n);
      expect(b["payable:payee-1"]).toBe(-(10_000n - 700n));
      expect(b["commission"]).toBe(-700n);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("refuses a payment that does not match its invoice, and a second payment of it", async () => {
      const { document: inv } = await invoice();
      const pay = (key: string, amount: bigint, currency = "SAR") =>
        docs.recordPayment({ book: "market", idempotency_key: key, invoice_id: inv.document_id, amount_minor: amount, currency, provider: null });
      expect(await refusalOf(() => pay("p-short", inv.amount_minor - 1n))).toBe("amount_mismatch");
      expect(await refusalOf(() => pay("p-cur", inv.amount_minor, "KWD"))).toBe("currency_mismatch");
      await pay("p-1", inv.amount_minor);
      expect(await refusalOf(() => pay("p-2", inv.amount_minor))).toBe("already_paid");
    });

    it("replays an idempotency key's own request and refuses a different one", async () => {
      const first = await invoice("inv-k");
      const again = await invoice("inv-k");
      expect(again.replayed).toBe(true);
      expect(again.document.document_id).toBe(first.document.document_id);
      expect(await refusalOf(() => invoice("inv-k", 20_000n))).toBe("idempotency_conflict");
      expect((await docs.listDocuments("market", "invoice")).length).toBe(1);
    });

    it("unwinds partial refunds in proportion until the payment is spent, then refuses", async () => {
      const payment = await paid();
      const total = payment.amount_minor;
      const third = total / 3n;
      for (const [i, amount] of [third, third, total - 2n * third].entries()) {
        const { document } = await docs.refund({
          book: "market",
          idempotency_key: `r-${i}`,
          payment_id: payment.document_id,
          amount_minor: amount,
          reason: "customer request",
          provider: null,
        });
        expect(document.kind).toBe("refund");
      }
      expect(await docs.remainingOf("market", payment.document_id)).toBe(0n);
      const b = await balances();
      // Everything the sale posted is back to zero: proportional unwinds sum exactly.
      expect(b["clearing"]).toBe(0n);
      expect(b["payable:payee-1"]).toBe(0n);
      expect(b["commission"]).toBe(0n);
      expect(b["tax"]).toBe(0n);
      expect(b["fees"]).toBe(0n);
      expect(b["discounts"]).toBe(0n);
      expect(
        await refusalOf(() =>
          docs.refund({ book: "market", idempotency_key: "r-over", payment_id: payment.document_id, amount_minor: 1n, reason: "x", provider: null }),
        ),
      ).toBe("exceeds_remaining");
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("lets concurrent refunds that together exceed the payment pass only as far as it goes", async () => {
      const payment = await paid();
      const share = (payment.amount_minor * 6n) / 10n;
      const results = await Promise.allSettled(
        [0, 1, 2, 3].map((i) =>
          docs.refund({ book: "market", idempotency_key: `race-${i}`, payment_id: payment.document_id, amount_minor: share, reason: "race", provider: null }),
        ),
      );
      const ok = results.filter((r) => r.status === "fulfilled");
      expect(ok.length).toBe(1);
      for (const r of results) if (r.status === "rejected") expect((r.reason as DocumentRefusal).code).toBe("exceeds_remaining");
      expect(await docs.remainingOf("market", payment.document_id)).toBe(payment.amount_minor - share);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("lets one refund key race itself into exactly one refund", async () => {
      const payment = await paid();
      const results = await Promise.all(
        [0, 1, 2].map(() =>
          docs.refund({ book: "market", idempotency_key: "same", payment_id: payment.document_id, amount_minor: 500n, reason: "dup", provider: null }),
        ),
      );
      expect(new Set(results.map((r) => r.document.document_id)).size).toBe(1);
      expect((await docs.listDocuments("market", "refund")).length).toBe(1);
      expect(await docs.remainingOf("market", payment.document_id)).toBe(payment.amount_minor - 500n);
    });

    it("parks a disputed amount, refuses refunds while open, and returns it when won", async () => {
      const payment = await paid();
      const { document: dispute } = await docs.openDispute({
        book: "market",
        idempotency_key: "d-1",
        payment_id: payment.document_id,
        amount_minor: 2_000n,
        provider: { provider: "tap", provider_reference: "dsp_1" },
      });
      expect((await balances())["disputes"]).toBe(2_000n);
      expect(
        await refusalOf(() =>
          docs.refund({ book: "market", idempotency_key: "r-d", payment_id: payment.document_id, amount_minor: 1n, reason: "x", provider: null }),
        ),
      ).toBe("dispute_open");
      expect(
        await refusalOf(() =>
          docs.openDispute({ book: "market", idempotency_key: "d-2", payment_id: payment.document_id, amount_minor: 1n, provider: null }),
        ),
      ).toBe("dispute_open");
      const { document: won } = await docs.resolveDispute({ book: "market", idempotency_key: "d-1:won", dispute_id: dispute.document_id, outcome: "won" });
      expect(won.resolves_document_id).toBe(dispute.document_id);
      const b = await balances();
      expect(b["disputes"]).toBe(0n);
      expect(b["clearing"]).toBe(payment.amount_minor);
      expect(await docs.remainingOf("market", payment.document_id)).toBe(payment.amount_minor);
      expect(
        await refusalOf(() => docs.resolveDispute({ book: "market", idempotency_key: "d-1:lost", dispute_id: dispute.document_id, outcome: "lost" })),
      ).toBe("already_resolved");
    });

    it("unwinds a lost dispute like a refund out of disputes, and caps refunds after it", async () => {
      const payment = await paid();
      const { document: dispute } = await docs.openDispute({
        book: "market",
        idempotency_key: "d-1",
        payment_id: payment.document_id,
        amount_minor: 3_000n,
        provider: null,
      });
      const { document: lost } = await docs.resolveDispute({ book: "market", idempotency_key: "d-1:lost", dispute_id: dispute.document_id, outcome: "lost" });
      expect(lost.kind).toBe("dispute_lost");
      expect(lost.unwound_minor).toBe(3_000n);
      const left = payment.amount_minor - 3_000n;
      expect(await docs.remainingOf("market", payment.document_id)).toBe(left);
      await docs.refund({ book: "market", idempotency_key: "rest", payment_id: payment.document_id, amount_minor: left, reason: "rest", provider: null });
      const b = await balances();
      expect(b["disputes"]).toBe(0n);
      expect(b["clearing"]).toBe(0n);
      expect(b["payable:payee-1"]).toBe(0n);
      expect(b["commission"]).toBe(0n);
    });

    it("posts a settlement net of the provider fee and a payout to the payee", async () => {
      const payment = await paid();
      const { document: settlement } = await docs.recordSettlement({
        book: "market",
        idempotency_key: "s-1",
        currency: "SAR",
        provider: { provider: "tap", provider_reference: "stl_1" },
        gross_minor: payment.amount_minor,
        provider_fee_minor: 250n,
        covers: ["chg_inv-1"],
      });
      expect(settlement.kind).toBe("settlement");
      await docs.recordPayout({
        book: "market",
        idempotency_key: "po-1",
        currency: "SAR",
        payee_reference: "payee-1",
        amount_minor: 10_000n - 700n,
        bank_reference: "bank-transfer-1",
      });
      const b = await balances();
      expect(b["clearing"]).toBe(0n);
      expect(b["payable:payee-1"]).toBe(0n);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("reconciles a provider report: matched, missing on either side, and mismatched amounts", async () => {
      const a = await paid("a");
      const b = await paid("b");
      await paid("c");
      const report = await docs.reconcile("market", "tap", [
        { provider_reference: "chg_a", kind: "payment", amount_minor: a.amount_minor, currency: "SAR" },
        { provider_reference: "chg_b", kind: "payment", amount_minor: b.amount_minor + 1n, currency: "SAR" },
        { provider_reference: "chg_z", kind: "payment", amount_minor: 1n, currency: "SAR" },
      ]);
      expect(report.matched).toEqual(["chg_a"]);
      expect(report.amount_mismatch).toEqual([
        {
          provider_reference: "chg_b",
          kind: "payment",
          books_minor: b.amount_minor,
          provider_minor: b.amount_minor + 1n,
          books_currency: "SAR",
          provider_currency: "SAR",
        },
      ]);
      expect(report.missing_in_books.map((l) => l.provider_reference)).toEqual(["chg_z"]);
      expect(report.missing_at_provider).toEqual(["chg_c"]);
      expect(report.balanced).toBe(false);
      expect((await docs.reconcile("move_pro", "tap", [])).balanced).toBe(true);
    });

    // ---- Directive §6.3: reconciliation never produces a false `balanced` ----

    const line = (ref: string, amount: bigint, extra: Partial<{ kind: "payment" | "refund"; currency: string; status: "succeeded" | "pending" | "failed" | "voided" }> = {}) => ({
      provider_reference: ref,
      kind: extra.kind ?? ("payment" as const),
      amount_minor: amount,
      currency: extra.currency ?? "SAR",
      ...(extra.status ? { status: extra.status } : {}),
    });

    const providerRefund = async (payment: FinanceDocument, key: string, amount: bigint) =>
      (
        await docs.refund({
          book: "market",
          idempotency_key: key,
          payment_id: payment.document_id,
          amount_minor: amount,
          reason: "customer request",
          provider: { provider: "tap", provider_reference: `re_${key}` },
        })
      ).document;

    it("§6.3 a reference listed twice in one report is a duplicate, never two matches and never balanced", async () => {
      const a = await paid("a");
      const report = await docs.reconcile("market", "tap", [line("chg_a", a.amount_minor), line("chg_a", a.amount_minor)]);
      expect(report.matched).toEqual([]);
      expect(report.duplicate_in_report).toEqual([{ provider_reference: "chg_a", kind: "payment", occurrences: 2 }]);
      // Not "missing at the provider" either: the provider did list it.
      expect(report.missing_at_provider).toEqual([]);
      expect(report.balanced).toBe(false);

      // Duplicated with a different amount: still a duplicate, still not balanced.
      const skew = await docs.reconcile("market", "tap", [line("chg_a", a.amount_minor), line("chg_a", 1n)]);
      expect(skew.matched).toEqual([]);
      expect(skew.duplicate_in_report[0]?.occurrences).toBe(2);
      expect(skew.balanced).toBe(false);

      // The same reference as a payment and as a refund are two different objects, not a duplicate.
      const refund = await providerRefund(a, "a1", 100n);
      const mixed = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor),
        line(refund.provider_reference!, 100n, { kind: "refund" }),
      ]);
      expect(mixed.duplicate_in_report).toEqual([]);
      expect(mixed.matched).toEqual(["chg_a", "re_a1"]);
      expect(mixed.balanced).toBe(true);
    });

    it("§6.3 a report submitted twice, or concatenated with itself, gives the same answer or a duplicate — never double matches", async () => {
      const a = await paid("a");
      const b = await paid("b");
      const lines = [line("chg_a", a.amount_minor), line("chg_b", b.amount_minor)];
      const before = await books.trialBalance("market");
      const first = await docs.reconcile("market", "tap", lines);
      const again = await docs.reconcile("market", "tap", [...lines].reverse());
      expect(first.balanced).toBe(true);
      expect(again).toEqual({ ...first, matched: [...first.matched].reverse() });
      expect(again.report_sha256).toBe(first.report_sha256);
      // Reconciliation reads only: nothing posted, nothing recorded.
      expect(await books.trialBalance("market")).toEqual(before);
      expect((await docs.listDocuments("market")).length).toBe(4);

      const doubled = await docs.reconcile("market", "tap", [...lines, ...lines]);
      expect(doubled.matched).toEqual([]);
      expect(doubled.duplicate_in_report.map((d) => d.provider_reference).sort()).toEqual(["chg_a", "chg_b"]);
      expect(doubled.report_sha256).not.toBe(first.report_sha256);
      expect(doubled.balanced).toBe(false);
    });

    it("§6.3 unknown references: reported missing on the side that lacks them", async () => {
      const a = await paid("a");
      const report = await docs.reconcile("market", "tap", [line("chg_a", a.amount_minor), line("chg_ghost", 500n), line("re_ghost", 10n, { kind: "refund" })]);
      expect(report.missing_in_books.map((l) => `${l.kind}:${l.provider_reference}`)).toEqual(["payment:chg_ghost", "refund:re_ghost"]);
      expect(report.balanced).toBe(false);
      // A reference recorded under the other provider is not this provider's.
      const moyasar = await docs.reconcile("market", "moyasar", [line("chg_a", a.amount_minor)]);
      expect(moyasar.missing_in_books.map((l) => l.provider_reference)).toEqual(["chg_a"]);
      expect(moyasar.missing_at_provider).toEqual([]);
      expect(moyasar.balanced).toBe(false);
      // A payment reported as a refund is not the payment.
      const wrongKind = await docs.reconcile("market", "tap", [line("chg_a", a.amount_minor, { kind: "refund" })]);
      expect(wrongKind.missing_in_books).toHaveLength(1);
      expect(wrongKind.missing_at_provider).toEqual(["chg_a"]);
      expect(wrongKind.balanced).toBe(false);
      // Another book's report sees nothing of this book.
      const other = await docs.reconcile("trust", "tap", [line("chg_a", a.amount_minor)]);
      expect(other.missing_in_books).toHaveLength(1);
      expect(other.balanced).toBe(false);
    });

    it("§6.3 a different amount or currency is a mismatch carrying both sides", async () => {
      const a = await paid("a");
      const b = await paid("b");
      const report = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor, { currency: "KWD" }),
        line("chg_b", b.amount_minor * 10n),
      ]);
      expect(report.matched).toEqual([]);
      expect(report.amount_mismatch).toEqual([
        { provider_reference: "chg_a", kind: "payment", books_minor: a.amount_minor, provider_minor: a.amount_minor, books_currency: "SAR", provider_currency: "KWD" },
        { provider_reference: "chg_b", kind: "payment", books_minor: b.amount_minor, provider_minor: b.amount_minor * 10n, books_currency: "SAR", provider_currency: "SAR" },
      ]);
      expect(report.balanced).toBe(false);
    });

    it("§6.3 a different operation status is a status mismatch; an unsettled object absent from the book is consistent", async () => {
      const a = await paid("a");
      const b = await paid("b");
      const c = await paid("c");
      const report = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor, { status: "failed" }),
        line("chg_b", b.amount_minor, { status: "voided" }),
        line("chg_c", c.amount_minor, { status: "pending" }),
      ]);
      expect(report.matched).toEqual([]);
      expect(report.status_mismatch.map((m) => `${m.provider_reference}:${m.provider_status}`)).toEqual([
        "chg_a:failed",
        "chg_b:voided",
        "chg_c:pending",
      ]);
      expect(report.missing_at_provider).toEqual([]);
      expect(report.balanced).toBe(false);

      const consistent = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor, { status: "succeeded" }),
        line("chg_b", b.amount_minor),
        line("chg_c", c.amount_minor),
        line("chg_declined", 999n, { status: "failed" }),
      ]);
      expect(consistent.unsettled_at_provider.map((l) => l.provider_reference)).toEqual(["chg_declined"]);
      expect(consistent.missing_in_books).toEqual([]);
      expect(consistent.balanced).toBe(true);
    });

    it("§6.3 partial amounts: partial refunds match exactly, a partial capture at the provider does not", async () => {
      const a = await paid("a");
      const r1 = await providerRefund(a, "p1", 1_000n);
      const r2 = await providerRefund(a, "p2", 2_500n);
      const ok = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor),
        line(r1.provider_reference!, 1_000n, { kind: "refund" }),
        line(r2.provider_reference!, 2_500n, { kind: "refund" }),
      ]);
      expect(ok.matched).toEqual(["chg_a", "re_p1", "re_p2"]);
      expect(ok.balanced).toBe(true);
      // The provider captured only part of the payment, and reports one refund as the sum of both.
      const partial = await docs.reconcile("market", "tap", [
        line("chg_a", a.amount_minor - 1_000n),
        line(r1.provider_reference!, 3_500n, { kind: "refund" }),
      ]);
      expect(partial.amount_mismatch.map((m) => m.provider_reference)).toEqual(["chg_a", "re_p1"]);
      expect(partial.missing_at_provider).toEqual(["re_p2"]);
      expect(partial.balanced).toBe(false);
    });

    it("§6.3 rounding differences of one minor unit are never absorbed", async () => {
      const a = await paid("a");
      const b = await paid("b");
      const report = await docs.reconcile("market", "tap", [line("chg_a", a.amount_minor + 1n), line("chg_b", b.amount_minor - 1n)]);
      expect(report.matched).toEqual([]);
      expect(report.amount_mismatch.map((m) => m.provider_minor - m.books_minor)).toEqual([1n, -1n]);
      expect(report.balanced).toBe(false);
    });

    it("§6.3 the since window bounds the book side only; nothing outside it is reported missing", async () => {
      await paid("a");
      const later = await docs.reconcile("market", "tap", [], "2999-01-01T00:00:00.000Z");
      expect(later.missing_at_provider).toEqual([]);
      expect(later.balanced).toBe(true);
      const all = await docs.reconcile("market", "tap", [], START.toISOString());
      expect(all.missing_at_provider).toEqual(["chg_a"]);
      expect(all.balanced).toBe(false);
    });

    it("§6.3 a malformed line refuses the whole report instead of being skipped", async () => {
      const a = await paid("a");
      const bad: unknown[] = [
        { ...line("chg_a", a.amount_minor), amount_minor: Number(a.amount_minor) },
        line("chg_a", 0n),
        line("chg_a", -5n),
        line("", 1n),
        line(" chg_a", a.amount_minor),
        line("chg_a", a.amount_minor, { currency: "XXX" }),
        { ...line("chg_a", a.amount_minor), kind: "chargeback" },
        { ...line("chg_a", a.amount_minor), status: "captured" },
        null,
      ];
      for (const entry of bad) {
        expect(await refusalOf(() => docs.reconcile("market", "tap", [line("chg_a", a.amount_minor), entry as never]))).toBe("invalid_report");
      }
      expect(await refusalOf(() => docs.reconcile("market", "tap", [], "not-a-date"))).toBe("invalid_report");
      expect(await refusalOf(() => docs.reconcile("market", "paypal" as never, []))).toBe("invalid_provider");
      expect(await refusalOf(() => docs.reconcile("bank" as never, "tap", []))).toBe("unknown_book");
    });

    it("keeps books apart: no book sees, pays, refunds or disputes another's documents", async () => {
      const payment = await paid("m", 10_000n, "market");
      const { document: moveInvoice } = await invoice("mv", 10_000n, "move_pro");
      expect(await docs.getDocument("move_pro", payment.document_id)).toBeUndefined();
      expect(
        await refusalOf(() =>
          docs.refund({ book: "move_pro", idempotency_key: "x", payment_id: payment.document_id, amount_minor: 1n, reason: "x", provider: null }),
        ),
      ).toBe("document_in_other_book");
      expect(
        await refusalOf(() =>
          docs.openDispute({ book: "trust", idempotency_key: "x", payment_id: payment.document_id, amount_minor: 1n, provider: null }),
        ),
      ).toBe("document_in_other_book");
      expect(
        await refusalOf(() =>
          docs.recordPayment({
            book: "market",
            idempotency_key: "x",
            invoice_id: moveInvoice.document_id,
            amount_minor: moveInvoice.amount_minor,
            currency: "SAR",
            provider: null,
          }),
        ),
      ).toBe("document_in_other_book");
      expect(
        await refusalOf(() =>
          docs.issueInvoice({
            book: "market",
            idempotency_key: "x",
            source_reference: "x",
            schedule: schedule("trust"),
            base_minor: 1_000n,
            mode: "sandbox",
            payee: { subscription: true },
          }),
        ),
      ).toBe("document_in_other_book");
      // The same key in two books is two documents.
      expect((await invoice("shared", 10_000n, "market")).replayed).toBe(false);
      expect((await invoice("shared", 10_000n, "trust")).replayed).toBe(false);
      expect((await books.trialBalance("move_pro")).length).toBe(0);
    });

    it("records a subscription invoice to the book's subscription revenue", async () => {
      const { document: inv } = await docs.issueInvoice({
        book: "move_pro",
        idempotency_key: "sub-1",
        source_reference: "subscription:provider-1:2026-12",
        schedule: schedule("move_pro", { discounts: [], customer_fees: [], commission: null }),
        base_minor: 5_000n,
        mode: "sandbox",
        payee: { subscription: true },
      });
      await docs.recordPayment({ book: "move_pro", idempotency_key: "sub-1:paid", invoice_id: inv.document_id, amount_minor: inv.amount_minor, currency: "SAR", provider: null });
      const b = await balances("move_pro");
      expect(b["subscription_revenue"]).toBe(-5_000n);
      expect(b["tax"]).toBe(-500n);
    });

    it("refuses an unapproved schedule in production and the same provider object twice", async () => {
      expect(
        await refusalOf(() =>
          docs.issueInvoice({
            book: "market",
            idempotency_key: "prod",
            source_reference: "x",
            schedule: schedule(),
            base_minor: 1_000n,
            mode: "production",
            payee: { payee_reference: "payee-1" },
          }),
        ),
      ).toBe("unapproved_in_production");
      await paid("one");
      const { document: inv } = await invoice("two");
      expect(
        await refusalOf(() =>
          docs.recordPayment({
            book: "market",
            idempotency_key: "two:paid",
            invoice_id: inv.document_id,
            amount_minor: inv.amount_minor,
            currency: "SAR",
            provider: { provider: "tap", provider_reference: "chg_one" },
          }),
        ),
      ).toBe("provider_object_recorded");
    });

    it("keeps amounts past 2^53 exact", async () => {
      const base = 2n ** 60n;
      const payment = await paid("huge", base);
      expect(payment.amount_minor > BigInt(Number.MAX_SAFE_INTEGER)).toBe(true);
      const stored = await docs.getDocument("market", payment.document_id);
      expect(stored?.amount_minor).toBe(payment.amount_minor);
      await docs.refund({ book: "market", idempotency_key: "huge-r", payment_id: payment.document_id, amount_minor: payment.amount_minor - 1n, reason: "x", provider: null });
      expect(await docs.remainingOf("market", payment.document_id)).toBe(1n);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    describe("the store refuses what the service would never send", () => {
      const row = (overrides: Partial<FinanceDocument>): FinanceDocument => ({
        document_id: randomUUID(),
        book: "market",
        kind: "invoice",
        currency: "SAR",
        amount_minor: 100n,
        idempotency_key: randomUUID(),
        request_sha256: "0".repeat(64),
        source_reference: "direct",
        related_document_id: null,
        follows_document_id: null,
        unwound_minor: null,
        resolves_document_id: null,
        journal_id: null,
        provider: null,
        provider_reference: null,
        detail: {},
        recorded_at: START.toISOString(),
        ...overrides,
      });
      const insert = (document: FinanceDocument) =>
        store.boundary.run(async (scope) => {
          await store.books.lockBook(document.book, scope);
          await store.books.insertDocument(document, scope);
        });

      it("refuses a refund in another book than its payment", async () => {
        const payment = await paid();
        expect(
          await errorOf(() =>
            insert(
              row({
                book: "trust",
                kind: "refund",
                related_document_id: payment.document_id,
                follows_document_id: payment.document_id,
                unwound_minor: 100n,
                journal_id: payment.journal_id,
              }),
            ),
          ),
        ).toMatch(/finance[ _]document/);
      });

      it("refuses an unwind past its payment", async () => {
        const payment = await paid();
        const { journal } = await books.post({
          book: "market",
          currency: "SAR",
          idempotency_key: "direct-j",
          source_reference: "direct",
          lines: [
            { account_id: (await store.books.findAccount("market", "clearing", "SAR"))!.account_id, amount_minor: -1n },
            { account_id: (await store.books.findAccount("market", "commission", "SAR"))!.account_id, amount_minor: 1n },
          ],
        });
        expect(
          await errorOf(() =>
            insert(
              row({
                kind: "refund",
                amount_minor: payment.amount_minor + 1n,
                related_document_id: payment.document_id,
                follows_document_id: payment.document_id,
                unwound_minor: payment.amount_minor + 1n,
                journal_id: journal.journal_id,
              }),
            ),
          ),
        ).toMatch(/finance[ _]document/);
      });

      it("refuses an invoice carrying a journal and a payment without one", async () => {
        const payment = await paid();
        expect(await errorOf(() => insert(row({ journal_id: payment.journal_id })))).toMatch(/finance[ _]document/);
        const { document: inv } = await invoice("bare");
        expect(await errorOf(() => insert(row({ kind: "payment", related_document_id: inv.document_id })))).toMatch(/finance[ _]document/);
      });

      it("refuses UPDATE and DELETE of a document", async () => {
        if (!pool) return;
        const { document } = await invoice();
        await expect(pool.query("update finance_document set amount_minor = 1 where document_id = $1", [document.document_id])).rejects.toThrow();
        await expect(pool.query("delete from finance_document where document_id = $1", [document.document_id])).rejects.toThrow();
      });
    });
  });
}
