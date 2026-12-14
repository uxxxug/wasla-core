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
import type {
  DocumentDetail,
  FinanceDocument,
  FinanceDocumentKind,
  FinanceProviderEvent,
  PaymentProviderName,
  ProviderEventOutcome,
} from "./documents.js";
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

interface DocumentRow {
  document_id: string;
  book: string;
  kind: string;
  currency: string;
  amount_minor: string;
  idempotency_key: string;
  request_sha256: string;
  source_reference: string;
  related_document_id: string | null;
  follows_document_id: string | null;
  unwound_minor: string | null;
  resolves_document_id: string | null;
  journal_id: string | null;
  provider: string | null;
  provider_reference: string | null;
  detail: DocumentDetail;
  recorded_at: Date;
}

interface ProviderEventRow {
  event_id: string;
  book: string;
  provider: string;
  provider_event_id: string;
  payload_sha256: string;
  provider_reference: string | null;
  verified_status: string | null;
  outcome: string;
  document_id: string | null;
  received_at: Date;
}

const DOCUMENT_COLUMNS = `document_id, book, kind, currency, amount_minor, idempotency_key, request_sha256,
  source_reference, related_document_id, follows_document_id, unwound_minor, resolves_document_id,
  journal_id, provider, provider_reference, detail, recorded_at`;
const PROVIDER_EVENT_COLUMNS = `event_id, book, provider, provider_event_id, payload_sha256,
  provider_reference, verified_status, outcome, document_id, received_at`;

const toDocument = (row: DocumentRow): FinanceDocument => ({
  document_id: row.document_id,
  book: row.book as FinanceBook,
  kind: row.kind as FinanceDocumentKind,
  currency: row.currency,
  amount_minor: BigInt(row.amount_minor),
  idempotency_key: row.idempotency_key,
  request_sha256: row.request_sha256,
  source_reference: row.source_reference,
  related_document_id: row.related_document_id,
  follows_document_id: row.follows_document_id,
  unwound_minor: row.unwound_minor === null ? null : BigInt(row.unwound_minor),
  resolves_document_id: row.resolves_document_id,
  journal_id: row.journal_id,
  provider: row.provider as PaymentProviderName | null,
  provider_reference: row.provider_reference,
  detail: row.detail,
  recorded_at: row.recorded_at.toISOString(),
});

const toProviderEvent = (row: ProviderEventRow): FinanceProviderEvent => ({
  event_id: row.event_id,
  book: row.book as FinanceBook,
  provider: row.provider as PaymentProviderName,
  provider_event_id: row.provider_event_id,
  payload_sha256: row.payload_sha256,
  provider_reference: row.provider_reference,
  verified_status: row.verified_status,
  outcome: row.outcome as ProviderEventOutcome,
  document_id: row.document_id,
  received_at: row.received_at.toISOString(),
});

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

  async insertDocument(document: FinanceDocument, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into finance_document (${DOCUMENT_COLUMNS})
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [
        document.document_id,
        document.book,
        document.kind,
        document.currency,
        document.amount_minor.toString(),
        document.idempotency_key,
        document.request_sha256,
        document.source_reference,
        document.related_document_id,
        document.follows_document_id,
        document.unwound_minor === null ? null : document.unwound_minor.toString(),
        document.resolves_document_id,
        document.journal_id,
        document.provider,
        document.provider_reference,
        // An array is passed as a Postgres array by `pg`; stringify so every
        // value reaches `jsonb` as JSON and the CHECK judges it as such.
        JSON.stringify(document.detail),
        document.recorded_at,
      ],
    );
  }

  private async oneDocument(sql: string, params: unknown[], scope: TransactionScope): Promise<FinanceDocument | undefined> {
    const result = await runner(this.pool, scope).query<DocumentRow>(sql, params);
    const row = result.rows[0];
    return row ? toDocument(row) : undefined;
  }

  async getDocument(documentId: string, scope: TransactionScope = NO_SCOPE): Promise<FinanceDocument | undefined> {
    return this.oneDocument(`select ${DOCUMENT_COLUMNS} from finance_document where document_id = $1`, [documentId], scope);
  }

  async findDocumentByKey(
    book: FinanceBook,
    idempotencyKey: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<FinanceDocument | undefined> {
    return this.oneDocument(
      `select ${DOCUMENT_COLUMNS} from finance_document where book = $1 and idempotency_key = $2`,
      [book, idempotencyKey],
      scope,
    );
  }

  async findProviderDocument(
    book: FinanceBook,
    provider: PaymentProviderName,
    kind: FinanceDocumentKind,
    providerReference: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<FinanceDocument | undefined> {
    return this.oneDocument(
      `select ${DOCUMENT_COLUMNS} from finance_document
       where book = $1 and provider = $2 and kind = $3 and provider_reference = $4`,
      [book, provider, kind, providerReference],
      scope,
    );
  }

  async unwindHeadOf(paymentId: string, scope: TransactionScope = NO_SCOPE): Promise<FinanceDocument | undefined> {
    return this.oneDocument(
      `select ${DOCUMENT_COLUMNS} from finance_document
       where related_document_id = $1 and kind in ('refund', 'dispute_lost')
       order by unwound_minor desc limit 1`,
      [paymentId],
      scope,
    );
  }

  async findResolutionOf(disputeId: string, scope: TransactionScope = NO_SCOPE): Promise<FinanceDocument | undefined> {
    return this.oneDocument(
      `select ${DOCUMENT_COLUMNS} from finance_document where resolves_document_id = $1`,
      [disputeId],
      scope,
    );
  }

  async listDocuments(
    book: FinanceBook,
    filter: { readonly kind?: FinanceDocumentKind; readonly related_document_id?: string } = {},
  ): Promise<readonly FinanceDocument[]> {
    const result = await this.pool.query<DocumentRow>(
      `select ${DOCUMENT_COLUMNS} from finance_document
       where book = $1 and ($2::text is null or kind = $2) and ($3::uuid is null or related_document_id = $3)
       order by recorded_at, document_id`,
      [book, filter.kind ?? null, filter.related_document_id ?? null],
    );
    return result.rows.map(toDocument);
  }

  async insertProviderEvent(event: FinanceProviderEvent, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into finance_provider_event (${PROVIDER_EVENT_COLUMNS}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        event.event_id,
        event.book,
        event.provider,
        event.provider_event_id,
        event.payload_sha256,
        event.provider_reference,
        event.verified_status,
        event.outcome,
        event.document_id,
        event.received_at,
      ],
    );
  }

  async findProviderEvent(
    book: FinanceBook,
    provider: PaymentProviderName,
    providerEventId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<FinanceProviderEvent | undefined> {
    const result = await runner(this.pool, scope).query<ProviderEventRow>(
      `select ${PROVIDER_EVENT_COLUMNS} from finance_provider_event
       where book = $1 and provider = $2 and provider_event_id = $3`,
      [book, provider, providerEventId],
    );
    const row = result.rows[0];
    return row ? toProviderEvent(row) : undefined;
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
