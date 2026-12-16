/**
 * Finance documents (migration 0032, ADR 0029 §5–§8): the business facts the
 * books' journals record. Append-only, one book and currency each.
 */
import type { FinanceBook } from "./domain.js";

export const FINANCE_DOCUMENT_KINDS = [
  "invoice",
  "payment",
  "refund",
  "dispute_opened",
  "dispute_won",
  "dispute_lost",
  "settlement",
  "payout",
] as const;
export type FinanceDocumentKind = (typeof FINANCE_DOCUMENT_KINDS)[number];

/** Kinds that take money back out of a payment: links in its unwind chain. */
export const UNWIND_KINDS: readonly FinanceDocumentKind[] = ["refund", "dispute_lost"];

export const PAYMENT_PROVIDERS = ["tap", "moyasar"] as const;
export type PaymentProviderName = (typeof PAYMENT_PROVIDERS)[number];

export const PROVIDER_EVENT_OUTCOMES = ["applied", "ignored"] as const;
export type ProviderEventOutcome = (typeof PROVIDER_EVENT_OUTCOMES)[number];

/** JSON-safe: bigints in `detail` are decimal strings. */
export type DocumentDetail = { readonly [key: string]: unknown };

export interface FinanceDocument {
  readonly document_id: string;
  readonly book: FinanceBook;
  readonly kind: FinanceDocumentKind;
  readonly currency: string;
  readonly amount_minor: bigint;
  readonly idempotency_key: string;
  readonly request_sha256: string;
  readonly source_reference: string;
  /** The payment a refund or dispute belongs to; the invoice a payment settles. */
  readonly related_document_id: string | null;
  /** For an unwind: the payment (first unwind) or the previous unwind. */
  readonly follows_document_id: string | null;
  /** For an unwind: everything unwound from the payment, this one included. */
  readonly unwound_minor: bigint | null;
  /** For a dispute resolution: the dispute it resolves. */
  readonly resolves_document_id: string | null;
  readonly journal_id: string | null;
  readonly provider: PaymentProviderName | null;
  readonly provider_reference: string | null;
  readonly detail: DocumentDetail;
  readonly recorded_at: string;
}

export interface FinanceProviderEvent {
  readonly event_id: string;
  readonly book: FinanceBook;
  readonly provider: PaymentProviderName;
  readonly provider_event_id: string;
  readonly payload_sha256: string;
  readonly provider_reference: string | null;
  /** The status CORE read back from the provider's API, never the webhook's word. */
  readonly verified_status: string | null;
  readonly outcome: ProviderEventOutcome;
  readonly document_id: string | null;
  readonly received_at: string;
}

export type DocumentRefusalCode =
  | "unknown_book"
  | "invalid_currency"
  | "invalid_idempotency_key"
  | "invalid_reference"
  | "invalid_amount"
  | "amount_out_of_range"
  | "idempotency_conflict"
  | "unknown_document"
  | "document_in_other_book"
  | "wrong_document_kind"
  | "currency_mismatch"
  | "amount_mismatch"
  | "exceeds_remaining"
  | "already_resolved"
  | "already_paid"
  | "dispute_open"
  | "missing_account"
  | "provider_object_recorded"
  | "invalid_provider"
  | "invalid_report";

export class DocumentRefusal extends Error {
  constructor(
    readonly code: DocumentRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "DocumentRefusal";
  }
}
