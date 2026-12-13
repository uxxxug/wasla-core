import type { ReferenceKeys } from "../../platform/persistence/reference-keys.js";
import { putRow } from "../../platform/persistence/row-rules.js";
import {
  journalMapWrite,
  journalOf,
  type TransactionScope,
} from "../../platform/persistence/transaction.js";
import type {
  FinanceAccount,
  FinanceBook,
  FinanceJournal,
  FinanceJournalLine,
  PostedJournal,
} from "./domain.js";

/**
 * Storage for the finance books.
 *
 * There is no update and no delete on this port, on purpose: the three tables
 * are append-only in the schema (`finance_*_no_mutation`), and the strongest
 * form of append-only is an operation that cannot be expressed.
 */
export interface BooksRepository {
  insertAccount(account: FinanceAccount, scope: TransactionScope): Promise<void>;
  getAccount(accountId: string, scope?: TransactionScope): Promise<FinanceAccount | undefined>;
  findAccount(
    book: FinanceBook,
    code: string,
    currency: string,
    scope?: TransactionScope,
  ): Promise<FinanceAccount | undefined>;
  listAccounts(book: FinanceBook): Promise<readonly FinanceAccount[]>;

  /**
   * Serialises every posting into one book, held until the transaction ends.
   * The chain needs it: two concurrent postings would otherwise both read the
   * same head and race for one sequence number. Books do not share a lock, so
   * Market postings never wait on Move Pro's.
   */
  lockBook(book: FinanceBook, scope: TransactionScope): Promise<void>;

  /** Journal header and every line, in one transaction. Refuses without one. */
  insertJournal(journal: FinanceJournal, lines: readonly FinanceJournalLine[], scope: TransactionScope): Promise<void>;
  getJournal(journalId: string, scope?: TransactionScope): Promise<PostedJournal | undefined>;
  findJournalByKey(book: FinanceBook, idempotencyKey: string, scope?: TransactionScope): Promise<PostedJournal | undefined>;
  findReversalOf(journalId: string, scope?: TransactionScope): Promise<FinanceJournal | undefined>;
  /** The newest journal of a book, by sequence. */
  headOf(book: FinanceBook, scope?: TransactionScope): Promise<FinanceJournal | undefined>;
  /** Every journal of a book with its lines, in sequence order. */
  listJournals(book: FinanceBook): Promise<readonly PostedJournal[]>;
}

export const OUTSIDE_TRANSACTION =
  "insertJournal must run inside a transaction: the balance trigger is checked at COMMIT " +
  "and the header and lines must reach it together";

const unique = (constraint: string): Error =>
  new Error(`duplicate key value violates unique constraint "${constraint}"`);

/** Reference backend. Same refusals as the schema, in the same words. */
export class InMemoryBooksRepository implements BooksRepository {
  private readonly accounts = new Map<string, FinanceAccount>();
  private readonly journals = new Map<string, FinanceJournal>();
  private readonly lines = new Map<string, FinanceJournalLine>();
  private readonly bookLocks = new Map<string, Promise<void>>();

  constructor(keys?: ReferenceKeys) {
    keys?.attach("finance_account", this.accounts);
    keys?.attach("finance_journal", this.journals);
    keys?.attach("finance_journal_line", this.lines);
  }

  async insertAccount(account: FinanceAccount, scope?: TransactionScope): Promise<void> {
    // Synchronous from here to the write: no await may separate check and set.
    if (this.accounts.has(account.account_id)) throw unique("finance_account_pkey");
    for (const existing of this.accounts.values()) {
      if (
        existing.book === account.book &&
        existing.code === account.code &&
        existing.currency === account.currency
      ) {
        throw unique("finance_account_book_code_currency_key");
      }
    }
    journalMapWrite(scope, this.accounts, account.account_id);
    putRow("finance_account", this.accounts, account.account_id, account);
  }

  async getAccount(accountId: string): Promise<FinanceAccount | undefined> {
    return this.accounts.get(accountId);
  }

  async findAccount(book: FinanceBook, code: string, currency: string): Promise<FinanceAccount | undefined> {
    return [...this.accounts.values()].find(
      (a) => a.book === book && a.code === code && a.currency === currency,
    );
  }

  async listAccounts(book: FinanceBook): Promise<readonly FinanceAccount[]> {
    return [...this.accounts.values()]
      .filter((a) => a.book === book)
      .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.currency < b.currency ? -1 : 1));
  }

  /**
   * Same contract as `pg_advisory_xact_lock`: per book, released when the
   * transaction settles. A released book's settled tail is kept, as the
   * account-link lock does: removing it would be a `Map.delete` in a reference
   * store, which the delete-path gate reserves for row removal.
   */
  async lockBook(book: FinanceBook, scope: TransactionScope): Promise<void> {
    const journal = journalOf(scope);
    if (!journal) throw new Error("a book lock must be taken inside a transaction");
    const tail = this.bookLocks.get(book) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.bookLocks.set(book, tail.then(() => held));
    journal.onSettle(release);
    await tail;
  }

  async insertJournal(
    journal: FinanceJournal,
    lines: readonly FinanceJournalLine[],
    scope: TransactionScope,
  ): Promise<void> {
    const tx = journalOf(scope);
    if (!tx) throw new Error(OUTSIDE_TRANSACTION);
    // Synchronous from here to the last write, as every reference store is.
    if (this.journals.has(journal.journal_id)) throw unique("finance_journal_pkey");
    for (const existing of this.journals.values()) {
      if (existing.book === journal.book && existing.idempotency_key === journal.idempotency_key) {
        throw unique("finance_journal_book_idempotency_key_key");
      }
    }
    for (const existing of this.journals.values()) {
      if (existing.book === journal.book && existing.sequence === journal.sequence) {
        throw unique("finance_journal_book_sequence_key");
      }
    }
    if (journal.reverses_journal_id !== null) {
      for (const existing of this.journals.values()) {
        if (existing.reverses_journal_id === journal.reverses_journal_id) {
          throw unique("finance_journal_reverses_journal_id_key");
        }
      }
    }
    journalMapWrite(scope, this.journals, journal.journal_id);
    putRow("finance_journal", this.journals, journal.journal_id, journal);
    for (const line of lines) {
      if (this.lines.has(line.line_id)) throw unique("finance_journal_line_pkey");
      for (const existing of this.lines.values()) {
        if (existing.journal_id === line.journal_id && existing.line_no === line.line_no) {
          throw unique("finance_journal_line_journal_id_line_no_key");
        }
      }
      journalMapWrite(scope, this.lines, line.line_id);
      putRow("finance_journal_line", this.lines, line.line_id, line);
    }
    // `finance_journal_balanced` / `finance_journal_line_balanced` and
    // `finance_journal_reversal_mirrors` are deferred constraint triggers in
    // migration 0030; they are judged at the commit point here as well.
    this.deferBalance(scope, journal.journal_id);
    if (journal.reverses_journal_id !== null) {
      this.deferMirror(scope, journal.journal_id, journal.reverses_journal_id);
    }
  }

  private linesOf(journalId: string): FinanceJournalLine[] {
    return [...this.lines.values()]
      .filter((line) => line.journal_id === journalId)
      .sort((a, b) => a.line_no - b.line_no);
  }

  /** Deferred `finance_journal_is_balanced()`, same wording as the trigger. */
  private deferBalance(scope: TransactionScope, journalId: string): void {
    journalOf(scope)?.defer(`finance_journal_balanced:${journalId}`, () => {
      const header = this.journals.get(journalId);
      if (!header) return;
      const lines = this.linesOf(journalId);
      if (lines.length !== header.line_count) {
        throw new Error(
          `finance journal ${journalId} has ${lines.length} lines but declares ${header.line_count}`,
        );
      }
      const total = lines.reduce((sum, line) => sum + line.amount_minor, 0n);
      if (total !== 0n) {
        throw new Error(`finance journal ${journalId} is not balanced: its lines sum to ${total}`);
      }
    });
  }

  /** Deferred `finance_journal_reversal_mirrors()`, same wording as the trigger. */
  private deferMirror(scope: TransactionScope, journalId: string, originalId: string): void {
    journalOf(scope)?.defer(`finance_journal_reversal_mirrors:${journalId}`, () => {
      const pending = this.linesOf(originalId).map((line) => `${line.account_id}|${-line.amount_minor}`);
      let stray = 0;
      for (const line of this.linesOf(journalId)) {
        const key = `${line.account_id}|${line.amount_minor}`;
        const at = pending.indexOf(key);
        if (at === -1) stray += 1;
        else pending.splice(at, 1);
      }
      if (stray + pending.length > 0) {
        throw new Error(
          `finance journal ${journalId}: a reversal must negate every line of journal ${originalId} exactly`,
        );
      }
    });
  }

  private posted(journal: FinanceJournal | undefined): PostedJournal | undefined {
    return journal === undefined ? undefined : { journal, lines: this.linesOf(journal.journal_id) };
  }

  async getJournal(journalId: string): Promise<PostedJournal | undefined> {
    return this.posted(this.journals.get(journalId));
  }

  async findJournalByKey(book: FinanceBook, idempotencyKey: string): Promise<PostedJournal | undefined> {
    return this.posted(
      [...this.journals.values()].find((j) => j.book === book && j.idempotency_key === idempotencyKey),
    );
  }

  async findReversalOf(journalId: string): Promise<FinanceJournal | undefined> {
    return [...this.journals.values()].find((j) => j.reverses_journal_id === journalId);
  }

  async headOf(book: FinanceBook): Promise<FinanceJournal | undefined> {
    let head: FinanceJournal | undefined;
    for (const journal of this.journals.values()) {
      if (journal.book === book && (head === undefined || journal.sequence > head.sequence)) head = journal;
    }
    return head;
  }

  async listJournals(book: FinanceBook): Promise<readonly PostedJournal[]> {
    return [...this.journals.values()]
      .filter((j) => j.book === book)
      .sort((a, b) => (a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1 : 0))
      .map((journal) => ({ journal, lines: this.linesOf(journal.journal_id) }));
  }
}

