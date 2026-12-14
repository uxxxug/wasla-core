/**
 * The payment gateway (ADR 0029 §7–§8): the only path from a payment provider
 * to a book. It owns three things:
 *
 *   * **Which provider, for which book.** Each (book, provider) pair has its
 *     own test credentials; a pair without them, or the whole layer when
 *     `WASLA_PAYMENTS_MODE` is not `sandbox`, refuses with
 *     `payments_disabled` / `provider_not_configured` before any network call.
 *   * **Webhooks, safely.** verify → dedupe by the provider's event id →
 *     re-read the object from the provider's API → apply through the documents
 *     service (idempotent by provider reference) → record the event in the
 *     book's inbox (`finance_provider_event`). The webhook body never decides
 *     an amount or a status.
 *   * **Refunds, once.** A refund through a provider is keyed by the caller's
 *     idempotency key; a retry after success returns the recorded refund
 *     without calling the provider again.
 *
 * No real transaction can happen through this file: config refuses live keys
 * and any mode but `sandbox`, and the adapters refuse live objects.
 */
import { randomUUID } from "node:crypto";
import type { Clock } from "../../platform/clock.js";
import type { TransactionBoundary } from "../../platform/persistence/transaction.js";
import { sha256Hex } from "../books/chain.js";
import { DocumentRefusal, type FinanceDocument, type PaymentProviderName } from "../books/documents.js";
import type { FinanceDocumentsService } from "../books/documents-service.js";
import type { FinanceBook } from "../books/domain.js";
import type { BooksRepository } from "../books/repository.js";
import { credentialKey, type PaymentsConfig } from "./config.js";
import { MoyasarAdapter, moyasarRefundReference } from "./moyasar.js";
import {
  ProviderRefusal,
  type CreatedPayment,
  type HttpTransport,
  type PaymentProviderAdapter,
  type ProviderPayment,
} from "./provider.js";
import { TapAdapter } from "./tap.js";

/** Metadata CORE puts on a provider payment, read back from the provider's API. */
export const INVOICE_METADATA = "wasla_invoice_id";
export const BOOK_METADATA = "wasla_book";

export interface CheckoutRequest {
  readonly book: FinanceBook;
  readonly provider: PaymentProviderName;
  readonly invoice_id: string;
  readonly idempotency_key: string;
  readonly redirect_url: string;
  readonly webhook_url: string | null;
}

export interface ProviderRefundRequest {
  readonly book: FinanceBook;
  readonly payment_id: string;
  readonly amount_minor: bigint;
  readonly reason: string;
  readonly idempotency_key: string;
}

export type ProviderRefundOutcome =
  | { readonly status: "recorded"; readonly document: FinanceDocument; readonly replayed: boolean }
  | { readonly status: "pending"; readonly provider_reference: string }
  | { readonly status: "failed"; readonly provider_reference: string };

export type WebhookOutcome =
  | { readonly outcome: "applied"; readonly document_id: string; readonly verified_status: string }
  | { readonly outcome: "ignored"; readonly reason: string; readonly verified_status: string | null }
  | { readonly outcome: "duplicate" };

export type AdapterFactory = (book: FinanceBook, provider: PaymentProviderName) => PaymentProviderAdapter | undefined;

/** Adapters from the parsed config: only configured pairs exist. */
export function adaptersFromConfig(config: PaymentsConfig, http: HttpTransport): AdapterFactory {
  const cache = new Map<string, PaymentProviderAdapter>();
  return (book, provider) => {
    if (config.mode !== "sandbox") return undefined;
    const key = credentialKey(book, provider);
    const credentials = config.credentials.get(key);
    if (!credentials) return undefined;
    let adapter = cache.get(key);
    if (!adapter) {
      adapter =
        provider === "tap"
          ? new TapAdapter(credentials.secret_key, http)
          : new MoyasarAdapter(credentials.secret_key, credentials.webhook_secret ?? "", http);
      cache.set(key, adapter);
    }
    return adapter;
  };
}

export class PaymentGateway {
  constructor(
    private readonly config: PaymentsConfig,
    private readonly adapters: AdapterFactory,
    private readonly documents: FinanceDocumentsService,
    private readonly repo: BooksRepository,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock,
    private readonly newId: () => string = randomUUID,
  ) {}

  get mode(): PaymentsConfig["mode"] {
    return this.config.mode;
  }

  private adapter(book: FinanceBook, provider: PaymentProviderName): PaymentProviderAdapter {
    if (this.config.mode !== "sandbox") {
      throw new ProviderRefusal("payments_disabled", "payment providers are disabled (WASLA_PAYMENTS_MODE is not sandbox)");
    }
    const adapter = this.adapters(book, provider);
    if (!adapter) throw new ProviderRefusal("provider_not_configured", `${provider} has no test credentials for the ${book} book`);
    return adapter;
  }

  /** Start a hosted checkout for an issued invoice. Amount and currency come from the invoice, never the caller. */
  async createCheckout(request: CheckoutRequest): Promise<CreatedPayment> {
    const adapter = this.adapter(request.book, request.provider);
    const invoice = await this.documents.getDocument(request.book, request.invoice_id);
    if (!invoice) throw new DocumentRefusal("unknown_document", `no invoice ${request.invoice_id} in the ${request.book} book`);
    if (invoice.kind !== "invoice") throw new DocumentRefusal("wrong_document_kind", `${request.invoice_id} is a ${invoice.kind}`);
    return adapter.createPayment({
      amount_minor: invoice.amount_minor,
      currency: invoice.currency,
      description: `WASLA ${request.book} invoice ${invoice.document_id}`,
      idempotency_key: request.idempotency_key,
      redirect_url: request.redirect_url,
      webhook_url: request.webhook_url,
      metadata: { [INVOICE_METADATA]: invoice.document_id, [BOOK_METADATA]: request.book },
    });
  }

  /** Refund a provider-captured payment through its provider, then record it. */
  async refund(request: ProviderRefundRequest): Promise<ProviderRefundOutcome> {
    const prior = await this.repo.findDocumentByKey(request.book, request.idempotency_key);
    if (prior) {
      // Same key: let the documents service decide replay vs. conflict.
      const replay = await this.documents.refund({
        book: request.book,
        idempotency_key: request.idempotency_key,
        payment_id: request.payment_id,
        amount_minor: request.amount_minor,
        reason: request.reason,
        provider: prior.provider === null ? null : { provider: prior.provider, provider_reference: prior.provider_reference! },
      });
      return { status: "recorded", ...replay };
    }
    const payment = await this.documents.getDocument(request.book, request.payment_id);
    if (!payment) throw new DocumentRefusal("unknown_document", `no payment ${request.payment_id} in the ${request.book} book`);
    if (payment.kind !== "payment") throw new DocumentRefusal("wrong_document_kind", `${request.payment_id} is a ${payment.kind}`);
    if (payment.provider === null || payment.provider_reference === null) {
      throw new DocumentRefusal("invalid_provider", `payment ${payment.document_id} was not taken through a provider`);
    }
    // Refuse what the books would refuse before asking the provider to move money.
    if (request.amount_minor > (await this.documents.remainingOf(request.book, payment.document_id))) {
      throw new DocumentRefusal("exceeds_remaining", `refund of ${request.amount_minor} exceeds what payment ${payment.document_id} has left`);
    }
    const adapter = this.adapter(request.book, payment.provider);
    const refund = await adapter.refund(
      payment.provider_reference,
      request.amount_minor,
      payment.currency,
      request.idempotency_key,
      request.reason,
    );
    if (refund.live) throw new ProviderRefusal("live_object", `${payment.provider} answered with a live refund; refusing`);
    if (refund.status !== "succeeded") return { status: refund.status, provider_reference: refund.reference };
    const recorded = await this.documents.refund({
      book: request.book,
      idempotency_key: request.idempotency_key,
      payment_id: payment.document_id,
      amount_minor: refund.amount_minor,
      reason: request.reason,
      provider: { provider: payment.provider, provider_reference: refund.reference },
    });
    return { status: "recorded", ...recorded };
  }

  async handleWebhook(
    book: FinanceBook,
    provider: PaymentProviderName,
    headers: Readonly<Record<string, string | undefined>>,
    rawBody: string,
  ): Promise<WebhookOutcome> {
    const adapter = this.adapter(book, provider);
    const verified = adapter.verifyWebhook(headers, rawBody);
    if (await this.repo.findProviderEvent(book, provider, verified.provider_event_id)) return { outcome: "duplicate" };

    let result: Exclude<WebhookOutcome, { outcome: "duplicate" }>;
    let reference: string = verified.payment_reference;
    if (verified.object === "refund") {
      reference = verified.refund_reference!;
      result = await this.applyRefundObject(book, adapter, verified.refund_reference!);
    } else {
      result = await this.applyPayment(book, adapter, await adapter.fetchPayment(verified.payment_reference));
    }

    const recorded = await this.boundary.run(async (scope) => {
      await this.repo.lockBook(book, scope);
      if (await this.repo.findProviderEvent(book, provider, verified.provider_event_id, scope)) return false;
      await this.repo.insertProviderEvent(
        {
          event_id: this.newId(),
          book,
          provider,
          provider_event_id: verified.provider_event_id,
          payload_sha256: sha256Hex(rawBody),
          provider_reference: reference,
          verified_status: result.verified_status,
          outcome: result.outcome,
          document_id: result.outcome === "applied" ? result.document_id : null,
          received_at: this.clock.now().toISOString(),
        },
        scope,
      );
      return true;
    });
    return recorded ? result : { outcome: "duplicate" };
  }

  /** Apply what the provider's API says about a payment. */
  private async applyPayment(
    book: FinanceBook,
    adapter: PaymentProviderAdapter,
    payment: ProviderPayment,
  ): Promise<Exclude<WebhookOutcome, { outcome: "duplicate" }>> {
    if (payment.live) throw new ProviderRefusal("live_object", `${adapter.name} reports payment ${payment.reference} as live; refusing`);
    const ignored = (reason: string) => ({ outcome: "ignored" as const, reason, verified_status: payment.status });
    if (payment.status !== "captured" && payment.status !== "refunded") return ignored(`payment is ${payment.status}`);
    if (payment.metadata[BOOK_METADATA] !== undefined && payment.metadata[BOOK_METADATA] !== book) {
      return ignored("payment belongs to another book");
    }
    const invoiceId = payment.metadata[INVOICE_METADATA];
    if (invoiceId === undefined) return ignored("payment carries no CORE invoice");

    let document: FinanceDocument;
    try {
      ({ document } = await this.documents.recordPayment({
        book,
        idempotency_key: `${adapter.name}:payment:${payment.reference}`,
        invoice_id: invoiceId,
        amount_minor: payment.amount_minor,
        currency: payment.currency,
        provider: { provider: adapter.name, provider_reference: payment.reference },
      }));
    } catch (error) {
      if (error instanceof DocumentRefusal) return ignored(`${error.code}: ${error.message}`);
      throw error;
    }

    // Moyasar reports refunds only as the payment's cumulative `refunded`.
    // Record whatever the books do not have yet as one refund named after the
    // new cumulative total — the same name the gateway's own refund call uses.
    if (payment.refunded_minor !== null && payment.refunded_minor > 0n) {
      const refunds = await this.repo.listDocuments(book, { kind: "refund", related_document_id: document.document_id });
      const booked = refunds
        .filter((r) => r.provider === adapter.name)
        .reduce((sum, r) => sum + r.amount_minor, 0n);
      if (payment.refunded_minor > booked) {
        const providerReference = moyasarRefundReference(payment.reference, payment.refunded_minor);
        try {
          const { document: refund } = await this.documents.refund({
            book,
            idempotency_key: `${adapter.name}:refund:${providerReference}`,
            payment_id: document.document_id,
            amount_minor: payment.refunded_minor - booked,
            reason: "refunded at the provider",
            provider: { provider: adapter.name, provider_reference: providerReference },
          });
          return { outcome: "applied", document_id: refund.document_id, verified_status: payment.status };
        } catch (error) {
          if (error instanceof DocumentRefusal) return ignored(`${error.code}: ${error.message}`);
          throw error;
        }
      }
    }
    return { outcome: "applied", document_id: document.document_id, verified_status: payment.status };
  }

  /** Apply what the provider's API says about a refund object (Tap). */
  private async applyRefundObject(
    book: FinanceBook,
    adapter: PaymentProviderAdapter,
    refundReference: string,
  ): Promise<Exclude<WebhookOutcome, { outcome: "duplicate" }>> {
    const refund = await adapter.fetchRefund(refundReference);
    if (refund === undefined) return { outcome: "ignored", reason: `${adapter.name} has no refund objects`, verified_status: null };
    if (refund.live) throw new ProviderRefusal("live_object", `${adapter.name} reports refund ${refund.reference} as live; refusing`);
    const ignored = (reason: string) => ({ outcome: "ignored" as const, reason, verified_status: refund.status });
    if (refund.status !== "succeeded") return ignored(`refund is ${refund.status}`);
    const payment = await this.repo.findProviderDocument(book, adapter.name, "payment", refund.payment_reference);
    if (!payment) return ignored(`no payment ${refund.payment_reference} in the ${book} book`);
    if (await this.repo.findProviderDocument(book, adapter.name, "refund", refund.reference)) {
      return ignored("refund already recorded");
    }
    if (refund.currency !== payment.currency) return ignored("refund currency differs from the payment's");
    try {
      const { document } = await this.documents.refund({
        book,
        idempotency_key: `${adapter.name}:refund:${refund.reference}`,
        payment_id: payment.document_id,
        amount_minor: refund.amount_minor,
        reason: "refunded at the provider",
        provider: { provider: adapter.name, provider_reference: refund.reference },
      });
      return { outcome: "applied", document_id: document.document_id, verified_status: refund.status };
    } catch (error) {
      if (error instanceof DocumentRefusal) return ignored(`${error.code}: ${error.message}`);
      throw error;
    }
  }
}
