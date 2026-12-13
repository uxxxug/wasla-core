import { randomUUID } from "node:crypto";
import type { Clock } from "../../platform/clock.js";
import type { TransactionBoundary, TransactionScope } from "../../platform/persistence/transaction.js";
import { journalHash, sha256Hex } from "./chain.js";
import {
  BooksRefusal,
  FINANCE_ACCOUNT_KINDS,
  FINANCE_BOOKS,
  GENESIS_HASH,
  INT8_MAX,
  INT8_MIN,
  type FinanceAccount,
  type FinanceAccountKind,
  type FinanceBook,
  type FinanceJournal,
  type FinanceJournalLine,
  type PostedJournal,
} from "./domain.js";
import type { BooksRepository } from "./repository.js";

const ACCOUNT_CODE = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const CURRENCY = /^[A-Z]{3}$/;
const MAX_KEY_LENGTH = 200;

export interface OpenAccountRequest {
  readonly book: FinanceBook;
  readonly kind: FinanceAccountKind;
  readonly code: string;
  readonly currency: string;
}

export interface PostingLine {
  readonly account_id: string;
  /** Signed minor units. Positive debits, negative credits. */
  readonly amount_minor: bigint;
}

export interface PostRequest {
  readonly book: FinanceBook;
  readonly currency: string;
  readonly idempotency_key: string;
  /** What this journal records, in the caller's terms: `order:<id>:paid`. */
  readonly source_reference: string;
  /** The provider settlement it belongs to, once known. */
  readonly settlement_reference?: string | null;
  readonly lines: readonly PostingLine[];
}

export interface ReverseRequest {
  readonly book: FinanceBook;
  readonly journal_id: string;
  readonly idempotency_key: string;
  readonly reason: string;
}

export interface PostOutcome extends PostedJournal {
  /** True when the idempotency key had already posted this exact request. */
  readonly replayed: boolean;
}

export interface AccountBalance {
  readonly account: FinanceAccount;
  readonly balance_minor: bigint;
}

export interface TrialBalance {
  readonly book: FinanceBook;
  readonly currency: string;
  readonly accounts: readonly AccountBalance[];
  /** Always 0n for a sound book; reported, not assumed. */
  readonly total_minor: bigint;
}

export type ChainVerdict =
  | { readonly ok: true; readonly book: FinanceBook; readonly length: number; readonly head_hash: string }
  | {
      readonly ok: false;
      readonly book: FinanceBook;
      readonly sequence: bigint;
      readonly journal_id: string;
      readonly problem: "sequence_gap" | "previous_link" | "previous_hash" | "hash_mismatch" | "unbalanced";
    };

function refuse(code: ConstructorParameters<typeof BooksRefusal>[0], message: string): never {
  throw new BooksRefusal(code, message);
}

function assertBook(book: string): asserts book is FinanceBook {
  if (!(FINANCE_BOOKS as readonly string[]).includes(book)) refuse("unknown_book", `unknown book "${book}"`);
}

function assertCurrency(currency: string): void {
  if (!CURRENCY.test(currency)) refuse("invalid_currency", `"${currency}" is not an ISO 4217 code`);
}

function assertKey(key: string): void {
  if (typeof key !== "string" || key.trim() === "" || key.length > MAX_KEY_LENGTH) {
    refuse("invalid_idempotency_key", `an idempotency key is 1–${MAX_KEY_LENGTH} characters, not blank`);
  }
}

function assertPresent(value: string | null | undefined, code: "invalid_reference" | "invalid_reason", what: string): void {
  if (typeof value !== "string" || value.trim() === "") refuse(code, `${what} must not be blank`);
}

/**
 * The books ledger (ADR 0029). Posts balanced, immutable journals into one
 * book at a time, reverses them, and proves the chain and the trial balance.
 *
 * Every write runs in its own transaction and takes the book's lock first, so
 * the head it chains to cannot move under it and an idempotent retry sees the
 * first attempt's result rather than racing it.
 */
export class FinanceBooksService {
  constructor(
    private readonly repo: BooksRepository,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock,
    private readonly newId: () => string = randomUUID,
  ) {}

  /** Idempotent by (book, code, currency); a different kind under that code is refused. */
  async openAccount(request: OpenAccountRequest): Promise<FinanceAccount> {
    assertBook(request.book);
    if (!(FINANCE_ACCOUNT_KINDS as readonly string[]).includes(request.kind)) {
      refuse("unknown_account_kind", `unknown account kind "${request.kind}"`);
    }
    if (!ACCOUNT_CODE.test(request.code)) {
      refuse("invalid_account_code", `account code "${request.code}" is not lower-case [a-z0-9._:-], 1–128 characters`);
    }
    assertCurrency(request.currency);
    return this.boundary.run(async (scope) => {
      await this.repo.lockBook(request.book, scope);
      const existing = await this.repo.findAccount(request.book, request.code, request.currency, scope);
      if (existing) {
        if (existing.kind !== request.kind) {
          refuse("account_conflict", `account ${request.code} is already open as ${existing.kind}`);
        }
        return existing;
      }
      const account: FinanceAccount = {
        account_id: this.newId(),
        book: request.book,
        kind: request.kind,
        code: request.code,
        currency: request.currency,
        opened_at: this.clock.now().toISOString(),
      };
      await this.repo.insertAccount(account, scope);
      return account;
    });
  }

  async post(request: PostRequest): Promise<PostOutcome> {
    return this.boundary.run(async (scope) => {
      await this.repo.lockBook(request.book, scope);
      return this.postLocked(scope, request);
    });
  }

  /**
   * `post`, inside the caller's transaction, for a unit of work that records
   * a journal together with something else (a document, an outbox event). The
   * caller must already hold `lockBook(request.book)` in `scope`: the lock is
   * not re-entrant in the reference store, so this does not take it again.
   */
  async postLocked(scope: TransactionScope, request: PostRequest): Promise<PostOutcome> {
    assertBook(request.book);
    assertCurrency(request.currency);
    assertKey(request.idempotency_key);
    assertPresent(request.source_reference, "invalid_reference", "source_reference");
    const settlement = request.settlement_reference ?? null;
    if (settlement !== null) assertPresent(settlement, "invalid_reference", "settlement_reference");
    this.assertLines(request.lines);

    const requestSha = sha256Hex(
      JSON.stringify([
        "post",
        request.book,
        request.currency,
        request.source_reference,
        settlement,
        request.lines.map((line) => [line.account_id, line.amount_minor.toString()]),
      ]),
    );

    {
      const replay = await this.replay(request.book, request.idempotency_key, requestSha, scope);
      if (replay) return replay;
      for (const [index, line] of request.lines.entries()) {
        const account = await this.repo.getAccount(line.account_id, scope);
        if (!account) refuse("unknown_account", `line ${index + 1}: no account ${line.account_id}`);
        if (account.book !== request.book) {
          refuse("account_in_other_book", `line ${index + 1}: account ${account.code} is in book ${account.book}, not ${request.book}`);
        }
        if (account.currency !== request.currency) {
          refuse("account_currency_mismatch", `line ${index + 1}: account ${account.code} is ${account.currency}, not ${request.currency}`);
        }
      }
      return this.append(scope, {
        book: request.book,
        currency: request.currency,
        kind: "posting",
        idempotency_key: request.idempotency_key,
        request_sha256: requestSha,
        source_reference: request.source_reference,
        settlement_reference: settlement,
        reverses_journal_id: null,
        reason: null,
        lines: request.lines,
      });
    }
  }

  /** Negates a posting line for line. A reversal is final: it cannot itself be reversed. */
  async reverse(request: ReverseRequest): Promise<PostOutcome> {
    assertBook(request.book);
    assertKey(request.idempotency_key);
    assertPresent(request.reason, "invalid_reason", "reason");
    const requestSha = sha256Hex(JSON.stringify(["reverse", request.book, request.journal_id, request.reason]));

    return this.boundary.run(async (scope) => {
      await this.repo.lockBook(request.book, scope);
      const replay = await this.replay(request.book, request.idempotency_key, requestSha, scope);
      if (replay) return replay;
      const original = await this.repo.getJournal(request.journal_id, scope);
      if (!original) refuse("unknown_journal", `no journal ${request.journal_id}`);
      if (original.journal.book !== request.book) {
        refuse("journal_in_other_book", `journal ${request.journal_id} is in book ${original.journal.book}`);
      }
      if (original.journal.kind === "reversal") {
        refuse("reversal_of_reversal", `journal ${request.journal_id} is a reversal; post a new journal instead`);
      }
      const existing = await this.repo.findReversalOf(request.journal_id, scope);
      if (existing) refuse("already_reversed", `journal ${request.journal_id} was reversed by ${existing.journal_id}`);
      return this.append(scope, {
        book: original.journal.book,
        currency: original.journal.currency,
        kind: "reversal",
        idempotency_key: request.idempotency_key,
        request_sha256: requestSha,
        source_reference: original.journal.source_reference,
        settlement_reference: original.journal.settlement_reference,
        reverses_journal_id: original.journal.journal_id,
        reason: request.reason,
        lines: original.lines.map((line) => ({ account_id: line.account_id, amount_minor: -line.amount_minor })),
      });
    });
  }

  /** Balance per account and the book total, per currency. */
  async trialBalance(book: FinanceBook): Promise<readonly TrialBalance[]> {
    assertBook(book);
    const accounts = await this.repo.listAccounts(book);
    const sums = new Map<string, bigint>();
    for (const { lines } of await this.repo.listJournals(book)) {
      for (const line of lines) sums.set(line.account_id, (sums.get(line.account_id) ?? 0n) + line.amount_minor);
    }
    const byCurrency = new Map<string, AccountBalance[]>();
    for (const account of accounts) {
      const list = byCurrency.get(account.currency) ?? [];
      list.push({ account, balance_minor: sums.get(account.account_id) ?? 0n });
      byCurrency.set(account.currency, list);
    }
    return [...byCurrency.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, list]) => ({
        book,
        currency,
        accounts: list,
        total_minor: list.reduce((sum, entry) => sum + entry.balance_minor, 0n),
      }));
  }

  /** Recomputes every link and digest of a book's chain from the stored rows. */
  async verifyChain(book: FinanceBook): Promise<ChainVerdict> {
    assertBook(book);
    let previous: FinanceJournal | undefined;
    let length = 0;
    for (const { journal, lines } of await this.repo.listJournals(book)) {
      const fail = (problem: Extract<ChainVerdict, { ok: false }>["problem"]): ChainVerdict => ({
        ok: false,
        book,
        sequence: journal.sequence,
        journal_id: journal.journal_id,
        problem,
      });
      const expectedSequence = previous === undefined ? 1n : previous.sequence + 1n;
      if (journal.sequence !== expectedSequence) return fail("sequence_gap");
      if (journal.previous_journal_id !== (previous?.journal_id ?? null)) return fail("previous_link");
      if (journal.previous_hash !== (previous?.hash ?? GENESIS_HASH)) return fail("previous_hash");
      if (lines.reduce((sum, line) => sum + line.amount_minor, 0n) !== 0n) return fail("unbalanced");
      const { hash, ...unhashed } = journal;
      if (journalHash(unhashed, lines) !== hash) return fail("hash_mismatch");
      previous = journal;
      length += 1;
    }
    return { ok: true, book, length, head_hash: previous?.hash ?? GENESIS_HASH };
  }

  private assertLines(lines: readonly PostingLine[]): void {
    if (!Array.isArray(lines) || lines.length < 2) refuse("too_few_lines", "a journal has at least two lines");
    let total = 0n;
    for (const [index, line] of lines.entries()) {
      if (typeof line.amount_minor !== "bigint") {
        refuse("amount_not_integer", `line ${index + 1}: amount_minor must be a bigint of minor units`);
      }
      if (line.amount_minor === 0n) refuse("zero_amount", `line ${index + 1}: a zero line records nothing`);
      if (line.amount_minor < INT8_MIN || line.amount_minor > INT8_MAX) {
        refuse("amount_out_of_range", `line ${index + 1}: ${line.amount_minor} is outside int8`);
      }
      total += line.amount_minor;
    }
    if (total !== 0n) refuse("unbalanced", `lines sum to ${total}, not 0`);
  }

  private async replay(
    book: FinanceBook,
    key: string,
    requestSha: string,
    scope: TransactionScope,
  ): Promise<PostOutcome | undefined> {
    const prior = await this.repo.findJournalByKey(book, key, scope);
    if (!prior) return undefined;
    if (prior.journal.request_sha256 !== requestSha) {
      refuse("idempotency_conflict", `idempotency key "${key}" already posted a different request in book ${book}`);
    }
    return { ...prior, replayed: true };
  }

  private async append(
    scope: TransactionScope,
    draft: Pick<
      FinanceJournal,
      | "book"
      | "currency"
      | "kind"
      | "idempotency_key"
      | "request_sha256"
      | "source_reference"
      | "settlement_reference"
      | "reverses_journal_id"
      | "reason"
    > & { readonly lines: readonly PostingLine[] },
  ): Promise<PostOutcome> {
    const head = await this.repo.headOf(draft.book, scope);
    const journalId = this.newId();
    const lines: FinanceJournalLine[] = draft.lines.map((line, index) => ({
      line_id: this.newId(),
      journal_id: journalId,
      line_no: index + 1,
      account_id: line.account_id,
      amount_minor: line.amount_minor,
    }));
    const { lines: _drafted, ...header } = draft;
    const unhashed: Omit<FinanceJournal, "hash"> = {
      ...header,
      journal_id: journalId,
      line_count: lines.length,
      sequence: head === undefined ? 1n : head.sequence + 1n,
      previous_journal_id: head?.journal_id ?? null,
      previous_hash: head?.hash ?? GENESIS_HASH,
      posted_at: this.clock.now().toISOString(),
    };
    const journal: FinanceJournal = { ...unhashed, hash: journalHash(unhashed, lines) };
    await this.repo.insertJournal(journal, lines, scope);
    return { journal, lines, replayed: false };
  }
}
