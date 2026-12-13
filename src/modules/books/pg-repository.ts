import { NO_SCOPE, type TransactionScope } from "../../platform/persistence/transaction.js";
import { runner, type Queryable } from "../../platform/persistence/postgres.js";
import type {
  FinanceAccount,
  FinanceAccountKind,
  FinanceBook,
  FinanceJournal,
  FinanceJournalKind,
  FinanceJournalLine,
  PostedJournal,
} from "./domain.js";
import { OUTSIDE_TRANSACTION, type BooksRepository } from "./repository.js";

interface AccountRow {
  account_id: string;
  book: string;
  kind: string;
  code: string;
  currency: string;
  opened_at: Date;
}

interface JournalRow {
  journal_id: string;
  book: string;
  currency: string;
  kind: string;
  idempotency_key: string;
  request_sha256: string;
  source_reference: string;
  settlement_reference: string | null;
  reverses_journal_id: string | null;
  reason: string | null;
  line_count: number;
  sequence: string;
  previous_journal_id: string | null;
  previous_hash: string;
  hash: string;
  posted_at: Date;
}

interface LineRow {
  line_id: string;
  journal_id: string;
  line_no: number;
  account_id: string;
  amount_minor: string;
}

const ACCOUNT_COLUMNS = `account_id, book, kind, code, currency, opened_at`;
const JOURNAL_COLUMNS = `journal_id, book, currency, kind, idempotency_key, request_sha256,
  source_reference, settlement_reference, reverses_journal_id, reason, line_count,
  sequence, previous_journal_id, previous_hash, hash, posted_at`;
const LINE_COLUMNS = `line_id, journal_id, line_no, account_id, amount_minor`;

const toAccount = (row: AccountRow): FinanceAccount => ({
  account_id: row.account_id,
  book: row.book as FinanceBook,
  kind: row.kind as FinanceAccountKind,
  code: row.code,
  currency: row.currency,
  opened_at: row.opened_at.toISOString(),
});

const toJournal = (row: JournalRow): FinanceJournal => ({
  journal_id: row.journal_id,
  book: row.book as FinanceBook,
  currency: row.currency,
  kind: row.kind as FinanceJournalKind,
  idempotency_key: row.idempotency_key,
  request_sha256: row.request_sha256,
  source_reference: row.source_reference,
  settlement_reference: row.settlement_reference,
  reverses_journal_id: row.reverses_journal_id,
  reason: row.reason,
  line_count: row.line_count,
  // `pg` hands `int8` back as a decimal string; `BigInt` keeps it exact where
  // a `Number` conversion would round past 2^53.
  sequence: BigInt(row.sequence),
  previous_journal_id: row.previous_journal_id,
  previous_hash: row.previous_hash,
  hash: row.hash,
  posted_at: row.posted_at.toISOString(),
});

const toLine = (row: LineRow): FinanceJournalLine => ({
  line_id: row.line_id,
  journal_id: row.journal_id,
  line_no: row.line_no,
  account_id: row.account_id,
  amount_minor: BigInt(row.amount_minor),
});

export class PgBooksRepository implements BooksRepository {
  constructor(private readonly pool: Queryable) {}

  async insertAccount(account: FinanceAccount, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into finance_account (${ACCOUNT_COLUMNS}) values ($1,$2,$3,$4,$5,$6)`,
      [account.account_id, account.book, account.kind, account.code, account.currency, account.opened_at],
    );
  }

  async getAccount(accountId: string, scope: TransactionScope = NO_SCOPE): Promise<FinanceAccount | undefined> {
    const result = await runner(this.pool, scope).query<AccountRow>(
      `select ${ACCOUNT_COLUMNS} from finance_account where account_id = $1`,
      [accountId],
    );
    const row = result.rows[0];
    return row ? toAccount(row) : undefined;
  }

  async findAccount(
    book: FinanceBook,
    code: string,
    currency: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<FinanceAccount | undefined> {
    const result = await runner(this.pool, scope).query<AccountRow>(
      `select ${ACCOUNT_COLUMNS} from finance_account where book = $1 and code = $2 and currency = $3`,
      [book, code, currency],
    );
    const row = result.rows[0];
    return row ? toAccount(row) : undefined;
  }

  async listAccounts(book: FinanceBook): Promise<readonly FinanceAccount[]> {
    const result = await this.pool.query<AccountRow>(
      `select ${ACCOUNT_COLUMNS} from finance_account where book = $1 order by code collate "C", currency`,
      [book],
    );
    return result.rows.map(toAccount);
  }

  async insertJournal(
    journal: FinanceJournal,
    lines: readonly FinanceJournalLine[],
    scope: TransactionScope,
  ): Promise<void> {
    const client = runner(this.pool, scope);
    if (client === this.pool) throw new Error(OUTSIDE_TRANSACTION);
    await client.query(
      `insert into finance_journal
         (journal_id, book, currency, kind, idempotency_key, request_sha256, source_reference,
          settlement_reference, reverses_journal_id, reason, line_count, sequence,
          previous_journal_id, previous_hash, hash, posted_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        journal.journal_id,
        journal.book,
        journal.currency,
        journal.kind,
        journal.idempotency_key,
        journal.request_sha256,
        journal.source_reference,
        journal.settlement_reference,
        journal.reverses_journal_id,
        journal.reason,
        journal.line_count,
        journal.sequence.toString(),
        journal.previous_journal_id,
        journal.previous_hash,
        journal.hash,
        journal.posted_at,
      ],
    );
    for (const line of lines) {
      await client.query(
        `insert into finance_journal_line (line_id, journal_id, line_no, account_id, amount_minor)
         values ($1,$2,$3,$4,$5)`,
        [line.line_id, line.journal_id, line.line_no, line.account_id, line.amount_minor.toString()],
      );
    }
  }

  private async linesOf(client: Queryable, journalIds: readonly string[]): Promise<Map<string, FinanceJournalLine[]>> {
    const byJournal = new Map<string, FinanceJournalLine[]>();
    if (journalIds.length === 0) return byJournal;
    const result = await client.query<LineRow>(
      `select ${LINE_COLUMNS} from finance_journal_line where journal_id = any($1::uuid[])
       order by journal_id, line_no`,
      [journalIds],
    );
    for (const row of result.rows) {
      const list = byJournal.get(row.journal_id) ?? [];
      list.push(toLine(row));
      byJournal.set(row.journal_id, list);
    }
    return byJournal;
  }

  private async posted(client: Queryable, rows: readonly JournalRow[]): Promise<PostedJournal[]> {
    const lines = await this.linesOf(client, rows.map((row) => row.journal_id));
    return rows.map((row) => ({ journal: toJournal(row), lines: lines.get(row.journal_id) ?? [] }));
  }

  async getJournal(journalId: string, scope: TransactionScope = NO_SCOPE): Promise<PostedJournal | undefined> {
    const client = runner(this.pool, scope);
    const result = await client.query<JournalRow>(
      `select ${JOURNAL_COLUMNS} from finance_journal where journal_id = $1`,
      [journalId],
    );
    return (await this.posted(client, result.rows))[0];
  }

  async findJournalByKey(
    book: FinanceBook,
    idempotencyKey: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<PostedJournal | undefined> {
    const client = runner(this.pool, scope);
    const result = await client.query<JournalRow>(
      `select ${JOURNAL_COLUMNS} from finance_journal where book = $1 and idempotency_key = $2`,
      [book, idempotencyKey],
    );
    return (await this.posted(client, result.rows))[0];
  }

  async findReversalOf(journalId: string, scope: TransactionScope = NO_SCOPE): Promise<FinanceJournal | undefined> {
    const result = await runner(this.pool, scope).query<JournalRow>(
      `select ${JOURNAL_COLUMNS} from finance_journal where reverses_journal_id = $1`,
      [journalId],
    );
    const row = result.rows[0];
    return row ? toJournal(row) : undefined;
  }

  async headOf(book: FinanceBook, scope: TransactionScope = NO_SCOPE): Promise<FinanceJournal | undefined> {
    const result = await runner(this.pool, scope).query<JournalRow>(
      `select ${JOURNAL_COLUMNS} from finance_journal where book = $1 order by sequence desc limit 1`,
      [book],
    );
    const row = result.rows[0];
    return row ? toJournal(row) : undefined;
  }

  async listJournals(book: FinanceBook): Promise<readonly PostedJournal[]> {
    const result = await this.pool.query<JournalRow>(
      `select ${JOURNAL_COLUMNS} from finance_journal where book = $1 order by sequence`,
      [book],
    );
    return this.posted(this.pool, result.rows);
  }

  /**
   * Kept last in the class: it is the one `select` with no `from`, and the
   * read-path parity parser pairs a `select` with the next `from` it finds.
   *
   * `hashtextextended` is the stable 64-bit hash, so every CORE process agrees
   * on the lock; the `finance_book:` prefix keeps these keys apart from the
   * account-link and trust keys that share the advisory-lock space.
   */
  async lockBook(book: FinanceBook, scope: TransactionScope): Promise<void> {
    if (scope.handle === null || scope.handle === undefined) {
      throw new Error("a book lock must be taken inside a transaction");
    }
    await runner(this.pool, scope).query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `finance_book:${book}`,
    ]);
  }
}
