import { randomUUID } from "node:crypto";
import type { Clock } from "../../platform/clock.js";
import type { TransactionBoundary, TransactionScope } from "../../platform/persistence/transaction.js";
import type { DeploymentMode } from "../money/policy.js";
import { sha256Hex } from "./chain.js";
import { computeCharge, type ChargeBreakdown, type ChargeSchedule } from "./charges.js";
import { isKnownCurrency } from "./currency.js";
import { FINANCE_BOOKS, INT8_MAX, type FinanceAccountKind, type FinanceBook } from "./domain.js";
import {
  DocumentRefusal,
  PAYMENT_PROVIDERS,
  UNWIND_KINDS,
  type DocumentDetail,
  type DocumentRefusalCode,
  type FinanceDocument,
  type FinanceDocumentKind,
  type PaymentProviderName,
} from "./documents.js";
import {
  bindAccounts,
  captureLines,
  disputeOpenedLines,
  payoutLines,
  settle,
  settlementLines,
  standing,
  unwindLines,
  type PostingRole,
  type RoleLine,
} from "./postings.js";
import type { BooksRepository } from "./repository.js";
import type { FinanceBooksService } from "./service.js";

const MAX_KEY_LENGTH = 200;
const PAYEE_REFERENCE = /^[a-z0-9][a-z0-9._:-]{0,100}$/;

/** Who the price is owed to: a payee of the book, or the book's own subscription revenue. */
export type InvoicePayee = { readonly payee_reference: string } | { readonly subscription: true };

export interface IssueInvoiceRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly source_reference: string;
  readonly schedule: ChargeSchedule;
  readonly base_minor: bigint;
  readonly mode: DeploymentMode;
  readonly payee: InvoicePayee;
}

export interface ProviderObject {
  readonly provider: PaymentProviderName;
  readonly provider_reference: string;
}

export interface RecordPaymentRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly invoice_id: string;
  readonly amount_minor: bigint;
  readonly currency: string;
  readonly provider: ProviderObject | null;
}

export interface RefundRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly payment_id: string;
  readonly amount_minor: bigint;
  readonly reason: string;
  readonly provider: ProviderObject | null;
}

export interface OpenDisputeRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly payment_id: string;
  readonly amount_minor: bigint;
  readonly provider: ProviderObject | null;
}

export interface ResolveDisputeRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly dispute_id: string;
  readonly outcome: "won" | "lost";
}

export interface SettlementRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly currency: string;
  readonly provider: ProviderObject;
  readonly gross_minor: bigint;
  readonly provider_fee_minor: bigint;
  /** Provider references of the payments and refunds the provider says this settlement covers. */
  readonly covers: readonly string[];
}

export interface PayoutRequest {
  readonly book: FinanceBook;
  readonly idempotency_key: string;
  readonly currency: string;
  readonly payee_reference: string;
  readonly amount_minor: bigint;
  readonly bank_reference: string;
}

export interface DocumentOutcome {
  readonly document: FinanceDocument;
  readonly replayed: boolean;
}

/**
 * What the provider says happened to the object a report line names. Optional
 * for compatibility with reports that list settled objects only; an absent
 * status means the provider reports the object as `succeeded` (captured for a
 * payment, completed for a refund). The books only ever record succeeded
 * objects, so any other status on a line the books hold is a difference.
 */
export const PROVIDER_LINE_STATUSES = ["succeeded", "pending", "failed", "voided"] as const;
export type ProviderLineStatus = (typeof PROVIDER_LINE_STATUSES)[number];

/** One line of a provider's settlement or transaction report. */
export interface ProviderReportLine {
  readonly provider_reference: string;
  readonly kind: "payment" | "refund";
  readonly amount_minor: bigint;
  readonly currency: string;
  readonly status?: ProviderLineStatus;
}

export interface ReconciliationMismatch {
  readonly provider_reference: string;
  readonly kind: "payment" | "refund";
  readonly books_minor: bigint;
  readonly provider_minor: bigint;
  readonly books_currency: string;
  readonly provider_currency: string;
}

export interface ReconciliationReport {
  readonly book: FinanceBook;
  readonly provider: PaymentProviderName;
  /** sha256 of the canonical report lines: the same report submitted twice has the same fingerprint. */
  readonly report_sha256: string;
  /** Each provider reference at most once, and only when it appeared once in the report. */
  readonly matched: readonly string[];
  /** The provider reports it (as succeeded); the book has no record. */
  readonly missing_in_books: readonly ProviderReportLine[];
  /** The book records it from this provider; the report does not list it. */
  readonly missing_at_provider: readonly string[];
  readonly amount_mismatch: readonly ReconciliationMismatch[];
  /**
   * A (kind, provider_reference) the report lists more than once. None of its
   * lines is matched: counting a duplicate once would hide that the provider
   * claims the money twice, and counting it twice would double the money.
   */
  readonly duplicate_in_report: readonly {
    readonly provider_reference: string;
    readonly kind: "payment" | "refund";
    readonly occurrences: number;
  }[];
  /** The book holds the object as succeeded; the provider reports another status. */
  readonly status_mismatch: readonly {
    readonly provider_reference: string;
    readonly kind: "payment" | "refund";
    readonly provider_status: ProviderLineStatus;
  }[];
  /** Not succeeded at the provider and not in the book: consistent, listed for the operator. */
  readonly unsettled_at_provider: readonly ProviderReportLine[];
  /** True only when every list above except `matched` and `unsettled_at_provider` is empty. */
  readonly balanced: boolean;
}

/** The account each role posts to in a book, opened on first use (ADR 0029 §5). */
const ROLE_ACCOUNT: Readonly<Record<Exclude<PostingRole, "payee">, FinanceAccountKind>> = {
  clearing: "clearing",
  collected: "collected",
  commission: "commission",
  fees: "fees",
  tax: "tax",
  discounts: "discounts",
  refunds: "refunds",
  disputes: "disputes",
};

function refuse(code: DocumentRefusalCode, message: string): never {
  throw new DocumentRefusal(code, message);
}

function assertBook(book: string): asserts book is FinanceBook {
  if (!(FINANCE_BOOKS as readonly string[]).includes(book)) refuse("unknown_book", `unknown book "${book}"`);
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key.trim() === "" || key.length > MAX_KEY_LENGTH) {
    refuse("invalid_idempotency_key", `an idempotency key is 1–${MAX_KEY_LENGTH} characters, not blank`);
  }
}

function assertCurrency(currency: string): void {
  if (!isKnownCurrency(currency)) refuse("invalid_currency", `"${currency}" is not a currency CORE knows the exponent of`);
}

function assertAmount(amount: bigint, what: string): void {
  if (typeof amount !== "bigint" || amount <= 0n) refuse("invalid_amount", `${what} must be a positive bigint of minor units`);
  if (amount > INT8_MAX) refuse("amount_out_of_range", `${what} ${amount} is outside int8`);
}

function assertProvider(provider: ProviderObject | null): void {
  if (provider === null) return;
  if (!(PAYMENT_PROVIDERS as readonly string[]).includes(provider.provider)) {
    refuse("invalid_provider", `unknown payment provider "${provider.provider}"`);
  }
  if (typeof provider.provider_reference !== "string" || provider.provider_reference.trim() === "") {
    refuse("invalid_reference", "a provider reference must not be blank");
  }
}

function assertPayee(reference: string): void {
  if (typeof reference !== "string" || !PAYEE_REFERENCE.test(reference)) {
    refuse("invalid_reference", `payee reference "${String(reference)}" is not lower-case [a-z0-9._:-], 1–101 characters`);
  }
}

function assertReportLine(line: ProviderReportLine, index: number): void {
  const at = `report line ${index}`;
  if (typeof line !== "object" || line === null) refuse("invalid_report", `${at} is not an object`);
  if (line.kind !== "payment" && line.kind !== "refund") refuse("invalid_report", `${at}: kind must be payment or refund`);
  if (typeof line.provider_reference !== "string" || line.provider_reference.trim() === "" || line.provider_reference !== line.provider_reference.trim()) {
    refuse("invalid_report", `${at}: provider_reference must be a non-blank reference without surrounding spaces`);
  }
  if (typeof line.amount_minor !== "bigint" || line.amount_minor <= 0n || line.amount_minor > INT8_MAX) {
    refuse("invalid_report", `${at}: amount_minor must be a positive bigint of minor units within int8`);
  }
  if (typeof line.currency !== "string" || !isKnownCurrency(line.currency)) refuse("invalid_report", `${at}: unknown currency`);
  if (line.status !== undefined && !(PROVIDER_LINE_STATUSES as readonly string[]).includes(line.status)) {
    refuse("invalid_report", `${at}: status must be one of ${PROVIDER_LINE_STATUSES.join(", ")}`);
  }
}

const json = (value: unknown): string =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : v));

/** A breakdown as JSON-safe detail: bigints become decimal strings. */
function breakdownDetail(b: ChargeBreakdown): DocumentDetail {
  return JSON.parse(json(b)) as DocumentDetail;
}

/** The six totals a capture posts, read back from an invoice's stored breakdown. */
function storedBreakdown(invoice: FinanceDocument): ChargeBreakdown {
  const b = invoice.detail["breakdown"] as Record<string, unknown> | undefined;
  if (!b) refuse("wrong_document_kind", `document ${invoice.document_id} carries no breakdown`);
  const big = (field: string): bigint => BigInt(String(b[field]));
  return {
    customer_total_minor: big("customer_total_minor"),
    platform_discount_minor: big("platform_discount_minor"),
    payee_net_minor: big("payee_net_minor"),
    commission_minor: big("commission_minor"),
    fee_minor: big("fee_minor"),
    tax_minor: big("tax_minor"),
  } as ChargeBreakdown;
}

/**
 * Finance documents (migration 0032, ADR 0029 §5–§8): invoices, payments,
 * refunds, disputes, settlements and payouts, each recorded together with the
 * balanced journal that moved its money, in one transaction, under the book's
 * lock. Every write is idempotent by (book, idempotency_key): a retry with the
 * same request returns the first result; a different request is refused.
 *
 * No price, rate, fee or tax is decided here: an invoice is computed from a
 * `ChargeSchedule`, which the charge engine refuses in production until the
 * owner has approved it.
 */
export class FinanceDocumentsService {
  constructor(
    private readonly repo: BooksRepository,
    private readonly books: FinanceBooksService,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock,
    private readonly newId: () => string = randomUUID,
  ) {}

  /** An invoice: what the customer owes under `schedule`. Moves no money. */
  async issueInvoice(request: IssueInvoiceRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    this.assertReference(request.source_reference);
    if (request.schedule.book !== request.book) {
      refuse("document_in_other_book", `schedule ${request.schedule.schedule_id} is for book ${request.schedule.book}, not ${request.book}`);
    }
    if ("payee_reference" in request.payee) assertPayee(request.payee.payee_reference);
    const breakdown = computeCharge(request.schedule, request.base_minor, request.mode);
    assertAmount(breakdown.customer_total_minor, "the invoice total");
    const payee = "payee_reference" in request.payee ? { payee_reference: request.payee.payee_reference } : { subscription: true };
    const sha = sha256Hex(json(["invoice", request.book, request.source_reference, payee, breakdown]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => ({
      kind: "invoice",
      currency: breakdown.currency,
      amount_minor: breakdown.customer_total_minor,
      source_reference: request.source_reference,
      journal_id: null,
      detail: { payee, breakdown: breakdownDetail(breakdown) },
      scope,
    }));
  }

  /** The customer paid an invoice in full: the capture journal and the payment, together. */
  async recordPayment(request: RecordPaymentRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertAmount(request.amount_minor, "the payment");
    assertCurrency(request.currency);
    assertProvider(request.provider);
    const sha = sha256Hex(json(["payment", request.book, request.invoice_id, request.amount_minor, request.currency, request.provider]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      const invoice = await this.documentIn(request.book, request.invoice_id, "invoice", scope);
      if (invoice.currency !== request.currency) {
        refuse("currency_mismatch", `invoice ${invoice.document_id} is in ${invoice.currency}, not ${request.currency}`);
      }
      if (invoice.amount_minor !== request.amount_minor) {
        refuse("amount_mismatch", `invoice ${invoice.document_id} is for ${invoice.amount_minor}, not ${request.amount_minor}`);
      }
      const prior = await this.repo.listDocuments(request.book, { kind: "payment", related_document_id: invoice.document_id });
      if (prior.length > 0) refuse("already_paid", `invoice ${invoice.document_id} is already paid by ${prior[0]!.document_id}`);
      await this.assertProviderObjectFree(request.book, "payment", request.provider, scope);
      const lines = captureLines(storedBreakdown(invoice));
      const journalId = await this.postRoles(scope, request.book, invoice.currency, request.idempotency_key, `invoice:${invoice.document_id}:paid`, lines, this.payeeOf(invoice));
      return {
        kind: "payment",
        currency: invoice.currency,
        amount_minor: request.amount_minor,
        source_reference: invoice.source_reference,
        related_document_id: invoice.document_id,
        journal_id: journalId,
        provider: request.provider,
        detail: {},
        scope,
      };
    });
  }

  /** A partial or full refund, unwound in proportion against what is still standing. */
  async refund(request: RefundRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertAmount(request.amount_minor, "the refund");
    assertProvider(request.provider);
    this.assertReference(request.reason, "a refund reason");
    const sha = sha256Hex(json(["refund", request.book, request.payment_id, request.amount_minor, request.reason, request.provider]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      const payment = await this.documentIn(request.book, request.payment_id, "payment", scope);
      if (await this.openDisputeOf(payment, scope)) {
        refuse("dispute_open", `payment ${payment.document_id} has an open dispute; resolve it before refunding`);
      }
      await this.assertProviderObjectFree(request.book, "refund", request.provider, scope);
      return this.unwind(scope, payment, "refund", request.amount_minor, request.idempotency_key, "clearing", null, request.provider, {
        reason: request.reason,
      });
    });
  }

  /** A chargeback opens: the provider withholds the amount from clearing. */
  async openDispute(request: OpenDisputeRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertAmount(request.amount_minor, "the disputed amount");
    assertProvider(request.provider);
    const sha = sha256Hex(json(["dispute_opened", request.book, request.payment_id, request.amount_minor, request.provider]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      const payment = await this.documentIn(request.book, request.payment_id, "payment", scope);
      if (await this.openDisputeOf(payment, scope)) refuse("dispute_open", `payment ${payment.document_id} already has an open dispute`);
      const remaining = payment.amount_minor - ((await this.repo.unwindHeadOf(payment.document_id, scope))?.unwound_minor ?? 0n);
      if (request.amount_minor > remaining) {
        refuse("exceeds_remaining", `cannot dispute ${request.amount_minor}; only ${remaining} of payment ${payment.document_id} remains`);
      }
      await this.assertProviderObjectFree(request.book, "dispute_opened", request.provider, scope);
      const journalId = await this.postRoles(scope, request.book, payment.currency, request.idempotency_key, `payment:${payment.document_id}:disputed`, disputeOpenedLines(request.amount_minor), null);
      return {
        kind: "dispute_opened",
        currency: payment.currency,
        amount_minor: request.amount_minor,
        source_reference: payment.source_reference,
        related_document_id: payment.document_id,
        journal_id: journalId,
        provider: request.provider,
        detail: {},
        scope,
      };
    });
  }

  /** Won: the withheld money returns to clearing. Lost: it is unwound from the sale like a refund. */
  async resolveDispute(request: ResolveDisputeRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    if (request.outcome !== "won" && request.outcome !== "lost") refuse("wrong_document_kind", `a dispute is won or lost, not "${String(request.outcome)}"`);
    const sha = sha256Hex(json(["dispute_resolved", request.book, request.dispute_id, request.outcome]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      const dispute = await this.documentIn(request.book, request.dispute_id, "dispute_opened", scope);
      const prior = await this.repo.findResolutionOf(dispute.document_id, scope);
      if (prior) refuse("already_resolved", `dispute ${dispute.document_id} was resolved by ${prior.document_id}`);
      const payment = await this.documentIn(request.book, dispute.related_document_id!, "payment", scope);
      if (request.outcome === "lost") {
        return this.unwind(scope, payment, "dispute_lost", dispute.amount_minor, request.idempotency_key, "disputes", dispute.document_id, null, {});
      }
      const lines = settle([
        { role: "clearing", amount_minor: dispute.amount_minor },
        { role: "disputes", amount_minor: -dispute.amount_minor },
      ]);
      const journalId = await this.postRoles(scope, request.book, payment.currency, request.idempotency_key, `dispute:${dispute.document_id}:won`, lines, null);
      return {
        kind: "dispute_won",
        currency: payment.currency,
        amount_minor: dispute.amount_minor,
        source_reference: payment.source_reference,
        related_document_id: payment.document_id,
        resolves_document_id: dispute.document_id,
        journal_id: journalId,
        detail: {},
        scope,
      };
    });
  }

  /** The provider paid `gross − fee` into the book's bank for the listed payments and refunds. */
  async recordSettlement(request: SettlementRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertCurrency(request.currency);
    assertAmount(request.gross_minor, "the settled gross");
    assertProvider(request.provider);
    const covers = [...request.covers].sort();
    const sha = sha256Hex(json(["settlement", request.book, request.currency, request.provider, request.gross_minor, request.provider_fee_minor, covers]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      await this.assertProviderObjectFree(request.book, "settlement", request.provider, scope);
      const lines = settlementLines(request.gross_minor, request.provider_fee_minor);
      const journalId = await this.postRoles(scope, request.book, request.currency, request.idempotency_key, `settlement:${request.provider.provider}:${request.provider.provider_reference}`, lines, null, request.provider.provider_reference);
      return {
        kind: "settlement",
        currency: request.currency,
        amount_minor: request.gross_minor,
        source_reference: `${request.provider.provider}:${request.provider.provider_reference}`,
        journal_id: journalId,
        provider: request.provider,
        detail: { provider_fee_minor: request.provider_fee_minor.toString(), covers },
        scope,
      };
    });
  }

  /** The book pays a payee what it is owed, out of the bank. */
  async recordPayout(request: PayoutRequest): Promise<DocumentOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertCurrency(request.currency);
    assertAmount(request.amount_minor, "the payout");
    assertPayee(request.payee_reference);
    this.assertReference(request.bank_reference, "a bank reference");
    const sha = sha256Hex(json(["payout", request.book, request.currency, request.payee_reference, request.amount_minor, request.bank_reference]));
    return this.write(request.book, request.idempotency_key, sha, async (scope) => {
      const journalId = await this.postRoles(scope, request.book, request.currency, request.idempotency_key, `payout:${request.payee_reference}`, payoutLines(request.amount_minor), { payee_reference: request.payee_reference });
      return {
        kind: "payout",
        currency: request.currency,
        amount_minor: request.amount_minor,
        source_reference: `payout:${request.payee_reference}`,
        journal_id: journalId,
        detail: { payee_reference: request.payee_reference, bank_reference: request.bank_reference },
        scope,
      };
    });
  }

  /**
   * Compares a provider's report with what this book recorded from that
   * provider: every payment and refund, matched by (kind, provider reference),
   * exact amount, currency and status. Reads only; the report is the result.
   * `since` bounds the book side to the report's window, so older documents
   * are not reported missing.
   *
   * `balanced` is true only when nothing differs. A reference the report lists
   * twice is a difference (`duplicate_in_report`), never two matches: the
   * earlier version pushed it into `matched` twice and could answer
   * `balanced: true` for a report that claimed the same money twice.
   */
  async reconcile(
    book: FinanceBook,
    provider: PaymentProviderName,
    report: readonly ProviderReportLine[],
    since?: string,
  ): Promise<ReconciliationReport> {
    assertBook(book);
    if (!(PAYMENT_PROVIDERS as readonly string[]).includes(provider)) {
      refuse("invalid_provider", `unknown payment provider "${String(provider)}"`);
    }
    if (!Array.isArray(report)) refuse("invalid_report", "a provider report is a list of lines");
    if (since !== undefined && (typeof since !== "string" || Number.isNaN(Date.parse(since)))) {
      refuse("invalid_report", `since "${String(since)}" is not a timestamp`);
    }
    // Validate every line before reading anything: a malformed line is refused,
    // never silently skipped — a skipped line is a difference nobody sees.
    report.forEach((line, index) => assertReportLine(line, index));

    const recorded = new Map<string, FinanceDocument>();
    for (const kind of ["payment", "refund"] as const) {
      for (const document of await this.repo.listDocuments(book, { kind })) {
        if (document.provider !== provider || document.provider_reference === null) continue;
        if (since !== undefined && document.recorded_at < since) continue;
        const key = `${kind}:${document.provider_reference}`;
        // Unique by (book, provider, kind, provider_reference) in the schema; a
        // second row would make every answer below unreliable, so stop.
        if (recorded.has(key)) throw new Error(`books invariant broken: ${key} recorded twice in book ${book}`);
        recorded.set(key, document);
      }
    }

    // Group the report by key first, so a reference listed twice is seen as a
    // duplicate before any of its lines can count as matched.
    const groups = new Map<string, ProviderReportLine[]>();
    for (const line of report) {
      const key = `${line.kind}:${line.provider_reference}`;
      const group = groups.get(key);
      if (group) group.push(line);
      else groups.set(key, [line]);
    }

    const matched: string[] = [];
    const missingInBooks: ProviderReportLine[] = [];
    const mismatch: ReconciliationMismatch[] = [];
    const duplicates: { provider_reference: string; kind: "payment" | "refund"; occurrences: number }[] = [];
    const statusMismatch: { provider_reference: string; kind: "payment" | "refund"; provider_status: ProviderLineStatus }[] = [];
    const unsettled: ProviderReportLine[] = [];
    for (const [key, lines] of groups) {
      const line = lines[0]!;
      if (lines.length > 1) {
        duplicates.push({ provider_reference: line.provider_reference, kind: line.kind, occurrences: lines.length });
        continue;
      }
      const document = recorded.get(key);
      const status = line.status ?? "succeeded";
      if (!document) {
        if (status === "succeeded") missingInBooks.push(line);
        else unsettled.push(line);
        continue;
      }
      if (status !== "succeeded") {
        statusMismatch.push({ provider_reference: line.provider_reference, kind: line.kind, provider_status: status });
        continue;
      }
      if (document.amount_minor !== line.amount_minor || document.currency !== line.currency) {
        mismatch.push({
          provider_reference: line.provider_reference,
          kind: line.kind,
          books_minor: document.amount_minor,
          provider_minor: line.amount_minor,
          books_currency: document.currency,
          provider_currency: line.currency,
        });
        continue;
      }
      matched.push(line.provider_reference);
    }
    const missingAtProvider = [...recorded.entries()]
      .filter(([key]) => !groups.has(key))
      .map(([, document]) => document.provider_reference!);
    return {
      book,
      provider,
      report_sha256: sha256Hex(
        json(
          report
            .map((l) => [l.kind, l.provider_reference, l.amount_minor, l.currency, l.status ?? "succeeded"])
            .sort((a, b) => (JSON.stringify(a.map(String)) < JSON.stringify(b.map(String)) ? -1 : 1)),
        ),
      ),
      matched,
      missing_in_books: missingInBooks,
      missing_at_provider: missingAtProvider,
      amount_mismatch: mismatch,
      duplicate_in_report: duplicates,
      status_mismatch: statusMismatch,
      unsettled_at_provider: unsettled,
      balanced:
        missingInBooks.length === 0 &&
        missingAtProvider.length === 0 &&
        mismatch.length === 0 &&
        duplicates.length === 0 &&
        statusMismatch.length === 0,
    };
  }

  async getDocument(book: FinanceBook, documentId: string): Promise<FinanceDocument | undefined> {
    assertBook(book);
    const document = await this.repo.getDocument(documentId);
    // A document of another book is not a document this book can see.
    return document?.book === book ? document : undefined;
  }

  listDocuments(book: FinanceBook, kind?: FinanceDocumentKind): Promise<readonly FinanceDocument[]> {
    assertBook(book);
    return this.repo.listDocuments(book, kind === undefined ? {} : { kind });
  }

  /** What is left to refund or dispute on a payment. */
  async remainingOf(book: FinanceBook, paymentId: string): Promise<bigint> {
    const payment = await this.repo.getDocument(paymentId);
    if (!payment || payment.book !== book || payment.kind !== "payment") refuse("unknown_document", `no payment ${paymentId} in book ${book}`);
    return payment.amount_minor - ((await this.repo.unwindHeadOf(paymentId))?.unwound_minor ?? 0n);
  }

  // ---- internals ------------------------------------------------------------

  private assertReference(value: string, what = "source_reference"): void {
    if (typeof value !== "string" || value.trim() === "") refuse("invalid_reference", `${what} must not be blank`);
  }

  private payeeOf(invoice: FinanceDocument): InvoicePayee {
    const payee = invoice.detail["payee"] as { payee_reference?: string; subscription?: boolean } | undefined;
    if (payee?.payee_reference) return { payee_reference: payee.payee_reference };
    return { subscription: true };
  }

  private async documentIn(
    book: FinanceBook,
    documentId: string,
    kind: FinanceDocumentKind,
    scope: TransactionScope,
  ): Promise<FinanceDocument> {
    const document = await this.repo.getDocument(documentId, scope);
    if (!document) refuse("unknown_document", `no document ${documentId}`);
    if (document.book !== book) refuse("document_in_other_book", `document ${documentId} is in book ${document.book}, not ${book}`);
    if (document.kind !== kind) refuse("wrong_document_kind", `document ${documentId} is a ${document.kind}, not a ${kind}`);
    return document;
  }

  private async openDisputeOf(payment: FinanceDocument, scope: TransactionScope): Promise<FinanceDocument | undefined> {
    for (const dispute of await this.repo.listDocuments(payment.book, { kind: "dispute_opened", related_document_id: payment.document_id })) {
      if (!(await this.repo.findResolutionOf(dispute.document_id, scope))) return dispute;
    }
    return undefined;
  }

  private async assertProviderObjectFree(
    book: FinanceBook,
    kind: FinanceDocumentKind,
    provider: ProviderObject | null,
    scope: TransactionScope,
  ): Promise<void> {
    if (provider === null) return;
    const existing = await this.repo.findProviderDocument(book, provider.provider, kind, provider.provider_reference, scope);
    if (existing) {
      refuse("provider_object_recorded", `${provider.provider} ${kind} ${provider.provider_reference} is already recorded as ${existing.document_id}`);
    }
  }

  /** Role lines of a journal, read back through the book's chart. */
  private async rolesOf(journalId: string, scope: TransactionScope, disputesAsClearing = false): Promise<RoleLine[]> {
    const posted = await this.repo.getJournal(journalId, scope);
    if (!posted) refuse("unknown_document", `no journal ${journalId}`);
    const lines: RoleLine[] = [];
    for (const line of posted.lines) {
      const account = await this.repo.getAccount(line.account_id, scope);
      if (!account) refuse("missing_account", `journal ${journalId} posts to an account that is not open`);
      const role = this.roleOfAccount(account.kind);
      lines.push({ role: disputesAsClearing && role === "disputes" ? "clearing" : role, amount_minor: line.amount_minor });
    }
    return lines;
  }

  private roleOfAccount(kind: FinanceAccountKind): PostingRole {
    if (kind === "payable" || kind === "subscription_revenue" || kind === "provider_payable") return "payee";
    const role = (Object.entries(ROLE_ACCOUNT) as [PostingRole, FinanceAccountKind][]).find(([, k]) => k === kind)?.[0];
    if (!role) refuse("missing_account", `no posting role is bound to account kind ${kind}`);
    return role;
  }

  /** A refund or lost dispute: the next link in the payment's unwind chain. */
  private async unwind(
    scope: TransactionScope,
    payment: FinanceDocument,
    kind: "refund" | "dispute_lost",
    amount: bigint,
    idempotencyKey: string,
    source: PostingRole,
    resolves: string | null,
    provider: ProviderObject | null,
    detail: DocumentDetail,
  ): Promise<DraftDocument> {
    const head = await this.repo.unwindHeadOf(payment.document_id, scope);
    const already = head?.unwound_minor ?? 0n;
    if (amount > payment.amount_minor - already) {
      refuse("exceeds_remaining", `cannot unwind ${amount}; only ${payment.amount_minor - already} of payment ${payment.document_id} remains`);
    }
    // What is still standing of the sale: the capture and every earlier
    // unwind, by role. Settlements and payouts move clearing and the payee's
    // balance on, but do not change what the sale owes each party.
    //
    // A lost dispute took its money out of `disputes`, where the opening had
    // parked it; for what the sale has left, that is money gone from clearing.
    const journals: RoleLine[][] = [await this.rolesOf(payment.journal_id!, scope)];
    for (const document of await this.repo.listDocuments(payment.book, { related_document_id: payment.document_id })) {
      if (!UNWIND_KINDS.includes(document.kind) || !document.journal_id) continue;
      journals.push(await this.rolesOf(document.journal_id, scope, document.kind === "dispute_lost"));
    }
    const remaining = standing(...journals);
    // A lost dispute's money left clearing when the dispute opened; unwinding
    // against `clearing` still measures what the sale has left, and the
    // source line takes it out of `disputes` instead.
    const lines = unwindLines(remaining, amount, source, "clearing");
    const invoice = payment.related_document_id ? await this.repo.getDocument(payment.related_document_id, scope) : undefined;
    const payee = invoice ? this.payeeOf(invoice) : null;
    const journalId = await this.postRoles(scope, payment.book, payment.currency, idempotencyKey, `payment:${payment.document_id}:${kind}`, lines, payee);
    return {
      kind,
      currency: payment.currency,
      amount_minor: amount,
      source_reference: payment.source_reference,
      related_document_id: payment.document_id,
      follows_document_id: head?.document_id ?? payment.document_id,
      unwound_minor: already + amount,
      resolves_document_id: resolves,
      journal_id: journalId,
      provider,
      detail,
      scope,
    };
  }

  /** Binds role lines to the book's accounts (opening them on first use) and posts them. */
  private async postRoles(
    scope: TransactionScope,
    book: FinanceBook,
    currency: string,
    idempotencyKey: string,
    sourceReference: string,
    lines: readonly RoleLine[],
    payee: InvoicePayee | null,
    settlementReference: string | null = null,
  ): Promise<string> {
    const accounts: Partial<Record<PostingRole, string>> = {};
    for (const line of lines) {
      if (accounts[line.role]) continue;
      accounts[line.role] = await this.accountFor(scope, book, currency, line.role, payee);
    }
    const posted = await this.books.postLocked(scope, {
      book,
      currency,
      idempotency_key: `document:${idempotencyKey}`,
      source_reference: sourceReference,
      settlement_reference: settlementReference,
      lines: bindAccounts(lines, accounts),
    });
    return posted.journal.journal_id;
  }

  private async accountFor(
    scope: TransactionScope,
    book: FinanceBook,
    currency: string,
    role: PostingRole,
    payee: InvoicePayee | null,
  ): Promise<string> {
    let kind: FinanceAccountKind;
    let code: string;
    if (role === "payee") {
      if (payee === null) refuse("missing_account", "no payee is known for this posting");
      if ("payee_reference" in payee) {
        kind = "payable";
        code = `payable:${payee.payee_reference}`;
      } else {
        kind = "subscription_revenue";
        code = "subscription_revenue";
      }
    } else {
      kind = ROLE_ACCOUNT[role];
      code = role;
    }
    const existing = await this.repo.findAccount(book, code, currency, scope);
    if (existing) {
      if (existing.kind !== kind) refuse("missing_account", `account ${code} is open as ${existing.kind}, not ${kind}`);
      return existing.account_id;
    }
    const account = { account_id: this.newId(), book, kind, code, currency, opened_at: this.clock.now().toISOString() };
    await this.repo.insertAccount(account, scope);
    return account.account_id;
  }

  /** The shared write path: lock the book, replay or refuse a reused key, record. */
  private write(
    book: FinanceBook,
    idempotencyKey: string,
    requestSha: string,
    draft: (scope: TransactionScope) => Promise<DraftDocument>,
  ): Promise<DocumentOutcome> {
    return this.boundary.run(async (scope) => {
      await this.repo.lockBook(book, scope);
      const prior = await this.repo.findDocumentByKey(book, idempotencyKey, scope);
      if (prior) {
        if (prior.request_sha256 !== requestSha) {
          refuse("idempotency_conflict", `idempotency key "${idempotencyKey}" already recorded a different request in book ${book}`);
        }
        return { document: prior, replayed: true };
      }
      const d = await draft(scope);
      const document: FinanceDocument = {
        document_id: this.newId(),
        book,
        kind: d.kind,
        currency: d.currency,
        amount_minor: d.amount_minor,
        idempotency_key: idempotencyKey,
        request_sha256: requestSha,
        source_reference: d.source_reference,
        related_document_id: d.related_document_id ?? null,
        follows_document_id: d.follows_document_id ?? null,
        unwound_minor: d.unwound_minor ?? null,
        resolves_document_id: d.resolves_document_id ?? null,
        journal_id: d.journal_id,
        provider: d.provider?.provider ?? null,
        provider_reference: d.provider?.provider_reference ?? null,
        detail: d.detail,
        recorded_at: this.clock.now().toISOString(),
      };
      await this.repo.insertDocument(document, scope);
      return { document, replayed: false };
    });
  }
}

interface DraftDocument {
  readonly kind: FinanceDocumentKind;
  readonly currency: string;
  readonly amount_minor: bigint;
  readonly source_reference: string;
  readonly related_document_id?: string | null;
  readonly follows_document_id?: string | null;
  readonly unwound_minor?: bigint | null;
  readonly resolves_document_id?: string | null;
  readonly journal_id: string | null;
  readonly provider?: ProviderObject | null;
  readonly detail: DocumentDetail;
  readonly scope: TransactionScope;
}
