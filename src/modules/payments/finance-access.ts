/**
 * The one authorised surface over the finance books, their documents and the
 * payment layer (ADR 0029 §2, §5–§8). This is what the composition root wires
 * and what any HTTP or event adapter must call; nothing outside it holds a
 * `FinanceDocumentsService` or a `PaymentGateway` that a request can reach.
 *
 * Four rules, each enforced here rather than remembered by a caller:
 *
 *   1. **The credential names the book.** Only a product's own service
 *      credential (role `service`, `service_name` one of `wasla-market`,
 *      `wasla-move`, `wasla-trust`) is answered, and the book is derived from
 *      it with `BOOK_FOR_SYSTEM`. No request carries a book, so Market can never
 *      read, post into or reconcile Move Pro's or Trust's book. Gated on the
 *      role and the name rather than on a new `Permission` value, for the
 *      reason `AccountLinkService.systemOf` gives: the v1 Permission enum is
 *      closed, and the role plus the name is the exact statement "this is that
 *      product".
 *   2. **Documents, not journals.** A product records invoices, payments,
 *      refunds, disputes, settlements and payouts; it cannot post an arbitrary
 *      journal. The books service is reachable only for its two reads (trial
 *      balance, chain verification), so the document layer is the only writer.
 *   3. **The deployment decides the pricing mode, never the caller.** Invoices
 *      are computed with the mode the composition root was given (`production`
 *      unless explicitly `sandbox`), so a caller cannot ask for an unapproved
 *      `non_production` schedule to be priced in production.
 *   4. **Payments degrade, the books do not.** With `WASLA_PAYMENTS_MODE`
 *      unset/`disabled`, or a (book, provider) without test credentials, every
 *      provider operation answers `unavailable` (503, retryable) before any
 *      network call, while documents, reads and reconciliation keep working.
 *      There is no production mode: `parsePaymentsConfig` refuses it, and live
 *      keys, at start-up.
 *
 * The legacy wallet ledger (`MoneyService`, `ledger_*`, ADR 0005) is a separate,
 * older layer: it records Move Pro's own provider captures relayed as
 * `move.payment.provider_*` events. This surface neither reads nor writes it
 * and does not consume those events, so one provider object cannot be booked
 * by both layers. Moving Move Pro onto the books is ADR 0029 §8 and needs the
 * owner's go-ahead.
 */
import {
  conflict,
  CoreError,
  forbidden,
  invalid,
  notFound,
  unauthenticated,
  unavailable,
} from "../../platform/errors.js";
import { ChargeRefusal, type ChargeSchedule } from "../books/charges.js";
import {
  DocumentRefusal,
  PAYMENT_PROVIDERS,
  type FinanceDocument,
  type FinanceDocumentKind,
  type PaymentProviderName,
} from "../books/documents.js";
import type {
  DocumentOutcome,
  FinanceDocumentsService,
  InvoicePayee,
  ProviderObject,
  ProviderReportLine,
  ReconciliationReport,
} from "../books/documents-service.js";
import { BOOK_FOR_SYSTEM, BooksRefusal, FINANCE_BOOKS, type FinanceBook } from "../books/domain.js";
import type { ChainVerdict, FinanceBooksService, TrialBalance } from "../books/service.js";
import { CurrencyError } from "../books/currency.js";
import { PostingTemplateError } from "../books/postings.js";
import type { DeploymentMode } from "../money/policy.js";
import { ACCOUNT_SYSTEMS, type AccountSystem } from "../identity-access/domain.js";
import type { AuthenticatedPrincipal, AuthorityReader } from "../identity-access/service.js";
import { credentialKey, type PaymentsConfig } from "./config.js";
import type { PaymentGateway, ProviderRefundOutcome, WebhookOutcome } from "./gateway.js";
import { ProviderRefusal, type CreatedPayment } from "./provider.js";

/** What a caller may know about the payment layer of its own book. Never a key. */
export interface PaymentsStatus {
  readonly book: FinanceBook;
  readonly mode: PaymentsConfig["mode"];
  /** Always false: no setting enables production payments (ADR 0029 §8). */
  readonly production_enabled: false;
  readonly providers: Readonly<Record<PaymentProviderName, { readonly configured: boolean }>>;
}

const NOT_FOUND_CODES = new Set(["unknown_document", "document_in_other_book", "unknown_journal", "journal_in_other_book", "unknown_account", "account_in_other_book"]);
const CONFLICT_CODES = new Set([
  "idempotency_conflict",
  "exceeds_remaining",
  "already_resolved",
  "already_paid",
  "dispute_open",
  "provider_object_recorded",
  "already_reversed",
  "account_conflict",
]);

/**
 * A domain refusal as the platform's error vocabulary, with the domain code
 * kept in `details.reason` so a caller can branch on it.
 */
export function financeError(error: unknown): unknown {
  if (error instanceof CoreError) return error;
  if (error instanceof DocumentRefusal || error instanceof BooksRefusal) {
    const details = { reason: error.code };
    if (NOT_FOUND_CODES.has(error.code)) return notFound(error.message, details);
    if (CONFLICT_CODES.has(error.code)) return conflict(error.message, details);
    return invalid(error.message, details);
  }
  if (error instanceof ChargeRefusal) {
    // An unapproved schedule in production is the owner's decision missing,
    // not a malformed request: forbidden, and it says why.
    if (error.code === "unapproved_in_production") return forbidden(error.message, { reason: error.code });
    return invalid(error.message, { reason: error.code });
  }
  if (error instanceof CurrencyError || error instanceof PostingTemplateError) {
    return invalid(error.message, { reason: "invalid_amount" });
  }
  if (error instanceof ProviderRefusal) {
    const details = { reason: error.code };
    switch (error.code) {
      case "payments_disabled":
      case "provider_not_configured":
      case "provider_error":
        return unavailable(error.message, details);
      case "invalid_signature":
        return unauthenticated(error.message);
      case "live_object":
        return forbidden(error.message, details);
      case "provider_mismatch":
        return conflict(error.message, details);
      case "malformed_webhook":
        return invalid(error.message, details);
    }
  }
  return error;
}

async function translated<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw financeError(error);
  }
}

export interface InvoiceInput {
  readonly idempotency_key: string;
  readonly source_reference: string;
  readonly schedule: ChargeSchedule;
  readonly base_minor: bigint;
  readonly payee: InvoicePayee;
}

export interface PaymentInput {
  readonly idempotency_key: string;
  readonly invoice_id: string;
  readonly amount_minor: bigint;
  readonly currency: string;
}

export interface RefundInput {
  readonly idempotency_key: string;
  readonly payment_id: string;
  readonly amount_minor: bigint;
  readonly reason: string;
}

export interface CheckoutInput {
  readonly provider: PaymentProviderName;
  readonly invoice_id: string;
  readonly idempotency_key: string;
  readonly redirect_url: string;
  readonly webhook_url: string | null;
}

export class FinanceAccess {
  constructor(
    private readonly documents: FinanceDocumentsService,
    private readonly books: FinanceBooksService,
    private readonly gateway: PaymentGateway,
    private readonly payments: PaymentsConfig,
    /** The pricing mode of this deployment; `production` unless the root says `sandbox`. */
    readonly chargeMode: DeploymentMode,
    /** Where the caller's CURRENT roles come from (B-42); never `actor.roles`. */
    private readonly authority: AuthorityReader,
  ) {}

  /** The book a credential speaks for, or `forbidden`. */
  async bookOf(actor: AuthenticatedPrincipal): Promise<FinanceBook> {
    // The role is read from the store at this call (B-42), not from the claims.
    const { roles } = await this.authority.currentAuthority(actor);
    if (!roles.includes("service")) {
      throw forbidden("the finance books are used by a product's own service credential");
    }
    const name = actor.service_name;
    if (name === null || !(ACCOUNT_SYSTEMS as readonly string[]).includes(name)) {
      throw forbidden(`only a product's own service credential has a book (${ACCOUNT_SYSTEMS.join(", ")})`);
    }
    return BOOK_FOR_SYSTEM[name as AccountSystem];
  }

  // ---- reads ---------------------------------------------------------------

  async getDocument(actor: AuthenticatedPrincipal, documentId: string): Promise<FinanceDocument> {
    const book = await this.bookOf(actor);
    return translated(async () => {
      const document = await this.documents.getDocument(book, documentId);
      // Another book's document answers exactly like a document that does not exist.
      if (!document) throw notFound(`no document ${documentId} in this book`);
      return document;
    });
  }

  async listDocuments(actor: AuthenticatedPrincipal, kind?: FinanceDocumentKind): Promise<readonly FinanceDocument[]> {
    const book = await this.bookOf(actor);
    return translated(() => this.documents.listDocuments(book, kind));
  }

  async trialBalance(actor: AuthenticatedPrincipal): Promise<readonly TrialBalance[]> {
    const book = await this.bookOf(actor);
    return translated(() => this.books.trialBalance(book));
  }

  async verifyChain(actor: AuthenticatedPrincipal): Promise<ChainVerdict> {
    const book = await this.bookOf(actor);
    return translated(() => this.books.verifyChain(book));
  }

  /** Read-only; works with payments disabled, because a report is an input, not a provider call. */
  async reconcile(
    actor: AuthenticatedPrincipal,
    provider: PaymentProviderName,
    report: readonly ProviderReportLine[],
    since?: string,
  ): Promise<ReconciliationReport> {
    const book = await this.bookOf(actor);
    return translated(() => this.documents.reconcile(book, provider, report, since));
  }

  async paymentsStatus(actor: AuthenticatedPrincipal): Promise<PaymentsStatus> {
    const book = await this.bookOf(actor);
    const providers = Object.fromEntries(
      PAYMENT_PROVIDERS.map((p) => [
        p,
        { configured: this.payments.mode === "sandbox" && this.payments.credentials.has(credentialKey(book, p)) },
      ]),
    ) as Record<PaymentProviderName, { configured: boolean }>;
    return { book, mode: this.payments.mode, production_enabled: false, providers };
  }

  // ---- documents (no provider involved) -------------------------------------

  async issueInvoice(actor: AuthenticatedPrincipal, input: InvoiceInput): Promise<DocumentOutcome> {
    const book = await this.bookOf(actor);
    return translated(() => this.documents.issueInvoice({ ...input, book, mode: this.chargeMode }));
  }

  /** A payment taken outside the provider layer (no provider object), e.g. bank transfer. */
  async recordPayment(actor: AuthenticatedPrincipal, input: PaymentInput): Promise<DocumentOutcome> {
    const book = await this.bookOf(actor);
    return translated(() => this.documents.recordPayment({ ...input, book, provider: null }));
  }

  /** A refund of a payment taken outside the provider layer. Provider payments refund through `refundThroughProvider`. */
  async recordRefund(actor: AuthenticatedPrincipal, input: RefundInput): Promise<DocumentOutcome> {
    const book = await this.bookOf(actor);
    return translated(async () => {
      const payment = await this.documents.getDocument(book, input.payment_id);
      if (payment && payment.provider !== null) {
        // Recording it here would book a refund the provider never made.
        throw invalid(`payment ${input.payment_id} was taken through ${payment.provider}; refund it through the provider`, {
          reason: "provider_payment",
        });
      }
      return this.documents.refund({ ...input, book, provider: null });
    });
  }

  // ---- provider operations (fail closed, degrade gracefully) ----------------

  async createCheckout(actor: AuthenticatedPrincipal, input: CheckoutInput): Promise<CreatedPayment> {
    const book = await this.bookOf(actor);
    return translated(() => this.gateway.createCheckout({ ...input, book }));
  }

  async refundThroughProvider(actor: AuthenticatedPrincipal, input: RefundInput): Promise<ProviderRefundOutcome> {
    const book = await this.bookOf(actor);
    return translated(() => this.gateway.refund({ ...input, book }));
  }

  /**
   * A provider's webhook. Unauthenticated by nature: the provider holds no
   * CORE credential. The book and provider come from the endpoint the provider
   * was configured with; the signature is verified with that (book, provider)'s
   * own secret, so a webhook signed for one book cannot be applied to another.
   */
  handleWebhook(
    book: string,
    provider: string,
    headers: Readonly<Record<string, string | undefined>>,
    rawBody: string,
  ): Promise<WebhookOutcome> {
    return translated(async () => {
      if (!(FINANCE_BOOKS as readonly string[]).includes(book)) throw notFound(`no book ${book}`);
      if (!(PAYMENT_PROVIDERS as readonly string[]).includes(provider)) throw notFound(`no provider ${provider}`);
      return this.gateway.handleWebhook(book as FinanceBook, provider as PaymentProviderName, headers, rawBody);
    });
  }

  /** Whether this deployment can reach any provider at all. */
  get paymentsMode(): PaymentsConfig["mode"] {
    return this.payments.mode;
  }
}

/** Re-exported so adapters type their inputs from one place. */
export type { ProviderObject };
