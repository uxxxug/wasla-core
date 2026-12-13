/**
 * The finance books ledger (ADR 0029 §1–§5), first slice.
 *
 * Three books, strictly separated: `market`, `move_pro`, `trust`. A journal
 * lives in exactly one book and one currency, balances to zero in integer
 * minor units, is never edited after it is posted, and is corrected only by a
 * reversal that negates it line for line. Journals of a book form a hash chain
 * by `sequence`.
 *
 * Amounts and sequences are `bigint`: an `int8` column holds values a
 * JavaScript `number` cannot represent exactly, and a ledger that rounds is
 * not a ledger.
 *
 * This is not the wallet ledger (ADR 0005, `ledger_*`), which is unchanged.
 */
import type { FinanceBook } from "../money/policy.js";
import { FINANCE_BOOKS } from "../money/policy.js";
import type { AccountSystem } from "../identity-access/domain.js";

export type { FinanceBook };
export { FINANCE_BOOKS };

/** ADR 0029 §2: the accounts a book needs. Closed, mirrored by `finance_account_kind_check`. */
export const FINANCE_ACCOUNT_KINDS = [
  "collected",
  "payable",
  "pending",
  "fees",
  "tax",
  "commission",
  "subscription_revenue",
  "refunds",
  "discounts",
  "disputes",
  "clearing",
  "provider_payable",
] as const;
export type FinanceAccountKind = (typeof FINANCE_ACCOUNT_KINDS)[number];

export const FINANCE_JOURNAL_KINDS = ["posting", "reversal"] as const;
export type FinanceJournalKind = (typeof FINANCE_JOURNAL_KINDS)[number];

/** The hash a book's first journal chains to. */
export const GENESIS_HASH = "0".repeat(64);

/** `int8`, the column every amount and sequence lives in. */
export const INT8_MIN = -(2n ** 63n);
export const INT8_MAX = 2n ** 63n - 1n;

export interface FinanceAccount {
  readonly account_id: string;
  readonly book: FinanceBook;
  readonly kind: FinanceAccountKind;
  /** Stable, lower-case, unique per (book, currency): `market:collected`, `merchant:<id>:payable`. */
  readonly code: string;
  readonly currency: string;
  readonly opened_at: string;
}

export interface FinanceJournal {
  readonly journal_id: string;
  readonly book: FinanceBook;
  readonly currency: string;
  readonly kind: FinanceJournalKind;
  readonly idempotency_key: string;
  /** SHA-256 of the canonical request, so a replayed key with a different body is refused. */
  readonly request_sha256: string;
  readonly source_reference: string;
  readonly settlement_reference: string | null;
  readonly reverses_journal_id: string | null;
  readonly reason: string | null;
  readonly line_count: number;
  readonly sequence: bigint;
  readonly previous_journal_id: string | null;
  readonly previous_hash: string;
  readonly hash: string;
  readonly posted_at: string;
}

export interface FinanceJournalLine {
  readonly line_id: string;
  readonly journal_id: string;
  readonly line_no: number;
  readonly account_id: string;
  /** Signed: positive debits, negative credits. Never zero. */
  readonly amount_minor: bigint;
}

export interface PostedJournal {
  readonly journal: FinanceJournal;
  readonly lines: readonly FinanceJournalLine[];
}

/**
 * Which book a calling system writes to (ADR 0029 §1). A caller never names
 * the book it posts into; CORE derives it from the authenticated system, so a
 * Market credential cannot post into the Move Pro book.
 */
export const BOOK_FOR_SYSTEM: Readonly<Record<AccountSystem, FinanceBook>> = {
  "wasla-market": "market",
  "wasla-move": "move_pro",
  "wasla-trust": "trust",
};

export function bookForSystem(system: AccountSystem): FinanceBook {
  return BOOK_FOR_SYSTEM[system];
}

export type BooksRefusalCode =
  | "unknown_book"
  | "unknown_account_kind"
  | "invalid_account_code"
  | "invalid_currency"
  | "account_conflict"
  | "invalid_idempotency_key"
  | "invalid_reference"
  | "too_few_lines"
  | "zero_amount"
  | "amount_not_integer"
  | "amount_out_of_range"
  | "unbalanced"
  | "unknown_account"
  | "account_in_other_book"
  | "account_currency_mismatch"
  | "idempotency_conflict"
  | "unknown_journal"
  | "journal_in_other_book"
  | "reversal_of_reversal"
  | "already_reversed"
  | "invalid_reason";

/** A request the books refuse, before anything is written. */
export class BooksRefusal extends Error {
  constructor(
    readonly code: BooksRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "BooksRefusal";
  }
}
