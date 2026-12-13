/**
 * The finance books ledger (ADR 0029, migration 0030), on both backends.
 *
 * What is asserted, in order: accounts open idempotently per book; a posting
 * is balanced, single-book, single-currency and integer; an idempotency key
 * replays its own request and refuses another; a reversal negates its posting
 * exactly once; books chain independently and the chain verifies; amounts past
 * 2^53 survive the round trip; concurrent postings into one book serialise
 * into one unbroken chain; and the database refuses the same things when the
 * service is bypassed and the repository is called directly.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { journalHash } from "../src/modules/books/chain.js";
import {
  BooksRefusal,
  GENESIS_HASH,
  INT8_MAX,
  bookForSystem,
  type FinanceAccount,
  type FinanceJournal,
  type FinanceJournalLine,
  type PostedJournal,
} from "../src/modules/books/domain.js";
import type { BooksRepository } from "../src/modules/books/repository.js";
import { FinanceBooksService } from "../src/modules/books/service.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const TABLES = "finance_journal_line, finance_journal, finance_account";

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

async function refusalOf(work: () => Promise<unknown>): Promise<BooksRefusal> {
  try {
    await work();
  } catch (error) {
    if (error instanceof BooksRefusal) return error;
    throw error;
  }
  throw new Error("expected a BooksRefusal, the request was accepted");
}

async function errorOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the write to be refused, it was accepted");
}

describe("bookForSystem", () => {
  it("derives the book from the calling system, never from the request", () => {
    expect(bookForSystem("wasla-market")).toBe("market");
    expect(bookForSystem("wasla-move")).toBe("move_pro");
    expect(bookForSystem("wasla-trust")).toBe("trust");
  });
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`finance books — ${backend.name}`, () => {
    let store: Persistence;
    let books: FinanceBooksService;
    let collected: FinanceAccount;
    let payable: FinanceAccount;
    let fees: FinanceAccount;

    beforeEach(async () => {
      store = await backend.make();
      books = new FinanceBooksService(store.books, store.boundary, new FixedClock(START));
      collected = await books.openAccount({ book: "market", kind: "collected", code: "market:collected", currency: "SAR" });
      payable = await books.openAccount({ book: "market", kind: "payable", code: "merchant:m1:payable", currency: "SAR" });
      fees = await books.openAccount({ book: "market", kind: "fees", code: "market:fees", currency: "SAR" });
    });

    const sale = (key: string, amount = 10_000n, fee = 250n) => ({
      book: "market" as const,
      currency: "SAR",
      idempotency_key: key,
      source_reference: `order:${key}:paid`,
      lines: [
        { account_id: collected.account_id, amount_minor: amount },
        { account_id: payable.account_id, amount_minor: -(amount - fee) },
        { account_id: fees.account_id, amount_minor: -fee },
      ],
    });

    it("opens an account once per (book, code, currency) and refuses a different kind under that code", async () => {
      const again = await books.openAccount({ book: "market", kind: "collected", code: "market:collected", currency: "SAR" });
      expect(again.account_id).toBe(collected.account_id);
      expect((await refusalOf(() =>
        books.openAccount({ book: "market", kind: "fees", code: "market:collected", currency: "SAR" }),
      )).code).toBe("account_conflict");
      // The same code in another book is another account: books share nothing.
      const moveCollected = await books.openAccount({ book: "move_pro", kind: "collected", code: "market:collected", currency: "SAR" });
      expect(moveCollected.account_id).not.toBe(collected.account_id);
      expect((await refusalOf(() =>
        books.openAccount({ book: "ledger" as never, kind: "fees", code: "x", currency: "SAR" }),
      )).code).toBe("unknown_book");
      expect((await refusalOf(() =>
        books.openAccount({ book: "market", kind: "fees", code: "Market Fees", currency: "SAR" }),
      )).code).toBe("invalid_account_code");
      expect((await refusalOf(() =>
        books.openAccount({ book: "market", kind: "fees", code: "market:fees2", currency: "sar" }),
      )).code).toBe("invalid_currency");
    });

    it("posts a balanced journal as the genesis of its book and the chain verifies", async () => {
      const outcome = await books.post(sale("o-1"));
      expect(outcome.replayed).toBe(false);
      expect(outcome.journal.sequence).toBe(1n);
      expect(outcome.journal.previous_journal_id).toBeNull();
      expect(outcome.journal.previous_hash).toBe(GENESIS_HASH);
      expect(outcome.journal.line_count).toBe(3);

      const second = await books.post(sale("o-2"));
      expect(second.journal.sequence).toBe(2n);
      expect(second.journal.previous_journal_id).toBe(outcome.journal.journal_id);
      expect(second.journal.previous_hash).toBe(outcome.journal.hash);

      // What was stored is what was hashed: re-read and recompute.
      const stored = await store.books.getJournal(second.journal.journal_id);
      expect(stored?.journal).toEqual(second.journal);
      expect(stored?.lines).toEqual(second.lines);

      expect(await books.verifyChain("market")).toEqual({
        ok: true,
        book: "market",
        length: 2,
        head_hash: second.journal.hash,
      });
      const [trial] = await books.trialBalance("market");
      expect(trial?.total_minor).toBe(0n);
      const balance = (id: string) => trial?.accounts.find((a) => a.account.account_id === id)?.balance_minor;
      expect(balance(collected.account_id)).toBe(20_000n);
      expect(balance(payable.account_id)).toBe(-19_500n);
      expect(balance(fees.account_id)).toBe(-500n);
    });

    it("refuses a malformed posting before anything is written", async () => {
      const lines = sale("x").lines;
      const cases: Array<[string, Parameters<FinanceBooksService["post"]>[0]]> = [
        ["unbalanced", { ...sale("u"), lines: [lines[0]!, { ...lines[1]!, amount_minor: -1n }] }],
        ["too_few_lines", { ...sale("t"), lines: [] }],
        ["zero_amount", { ...sale("z"), lines: [...lines, { account_id: fees.account_id, amount_minor: 0n }] }],
        ["amount_not_integer", { ...sale("n"), lines: [{ ...lines[0]!, amount_minor: 100 as never }, { ...lines[1]!, amount_minor: -100n }] }],
        ["amount_out_of_range", { ...sale("r"), lines: [{ ...lines[0]!, amount_minor: INT8_MAX + 1n }, { ...lines[1]!, amount_minor: -(INT8_MAX + 1n) }] }],
        ["unknown_account", { ...sale("a"), lines: [{ account_id: randomUUID(), amount_minor: 5n }, { ...lines[1]!, amount_minor: -5n }] }],
        ["invalid_currency", { ...sale("c"), currency: "SR" }],
        ["invalid_idempotency_key", { ...sale("k"), idempotency_key: "  " }],
        ["invalid_reference", { ...sale("s"), source_reference: " " }],
      ];
      for (const [code, request] of cases) {
        expect((await refusalOf(() => books.post(request))).code, code).toBe(code);
      }
      expect(await store.books.listJournals("market")).toEqual([]);
    });

    it("keeps books apart: no account of one book can appear in another's journal", async () => {
      const moveClearing = await books.openAccount({ book: "move_pro", kind: "clearing", code: "move:clearing", currency: "SAR" });
      const usd = await books.openAccount({ book: "market", kind: "clearing", code: "market:clearing", currency: "USD" });
      const lines = sale("x").lines;
      expect((await refusalOf(() =>
        books.post({ ...sale("cross"), lines: [lines[0]!, { account_id: moveClearing.account_id, amount_minor: -10_000n }] }),
      )).code).toBe("account_in_other_book");
      expect((await refusalOf(() =>
        books.post({ ...sale("fx"), lines: [lines[0]!, { account_id: usd.account_id, amount_minor: -10_000n }] }),
      )).code).toBe("account_currency_mismatch");

      // Each book chains on its own: Move Pro's first journal is its genesis.
      await books.post(sale("m-1"));
      const moveFees = await books.openAccount({ book: "move_pro", kind: "fees", code: "move:fees", currency: "SAR" });
      const move = await books.post({
        book: "move_pro",
        currency: "SAR",
        idempotency_key: "m-1",
        source_reference: "job:1:paid",
        lines: [
          { account_id: moveClearing.account_id, amount_minor: 700n },
          { account_id: moveFees.account_id, amount_minor: -700n },
        ],
      });
      expect(move.replayed).toBe(false);
      expect(move.journal.sequence).toBe(1n);
      expect(move.journal.previous_hash).toBe(GENESIS_HASH);
      expect((await books.verifyChain("move_pro")).ok).toBe(true);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("replays an idempotency key's own request and refuses a different one", async () => {
      const first = await books.post(sale("idem"));
      const again = await books.post(sale("idem"));
      expect(again.replayed).toBe(true);
      expect(again.journal).toEqual(first.journal);
      expect(again.lines).toEqual(first.lines);
      expect((await refusalOf(() => books.post(sale("idem", 10_001n)))).code).toBe("idempotency_conflict");
      expect((await store.books.listJournals("market")).length).toBe(1);
    });

    it("reverses a posting line for line, once, and never reverses a reversal", async () => {
      const posted = await books.post(sale("rev"));
      const reversal = await books.reverse({
        book: "market",
        journal_id: posted.journal.journal_id,
        idempotency_key: "rev:undo",
        reason: "customer cancelled before dispatch",
      });
      expect(reversal.journal.kind).toBe("reversal");
      expect(reversal.journal.reverses_journal_id).toBe(posted.journal.journal_id);
      expect(reversal.lines.map((l) => [l.account_id, l.amount_minor])).toEqual(
        posted.lines.map((l) => [l.account_id, -l.amount_minor]),
      );
      const [trial] = await books.trialBalance("market");
      expect(trial?.accounts.every((a) => a.balance_minor === 0n)).toBe(true);

      // The original is untouched: correction is a new journal, not an edit.
      expect((await store.books.getJournal(posted.journal.journal_id))?.journal).toEqual(posted.journal);

      const retry = await books.reverse({
        book: "market",
        journal_id: posted.journal.journal_id,
        idempotency_key: "rev:undo",
        reason: "customer cancelled before dispatch",
      });
      expect(retry.replayed).toBe(true);
      expect((await refusalOf(() =>
        books.reverse({ book: "market", journal_id: posted.journal.journal_id, idempotency_key: "rev:undo-2", reason: "again" }),
      )).code).toBe("already_reversed");
      expect((await refusalOf(() =>
        books.reverse({ book: "market", journal_id: reversal.journal.journal_id, idempotency_key: "rev:undo-3", reason: "undo the undo" }),
      )).code).toBe("reversal_of_reversal");
      expect((await refusalOf(() =>
        books.reverse({ book: "move_pro", journal_id: posted.journal.journal_id, idempotency_key: "rev:x", reason: "wrong book" }),
      )).code).toBe("journal_in_other_book");
      expect((await refusalOf(() =>
        books.reverse({ book: "market", journal_id: randomUUID(), idempotency_key: "rev:y", reason: "nothing" }),
      )).code).toBe("unknown_journal");
      expect((await refusalOf(() =>
        books.reverse({ book: "market", journal_id: posted.journal.journal_id, idempotency_key: "rev:z", reason: " " }),
      )).code).toBe("invalid_reason");
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("keeps amounts past 2^53 exact through storage", async () => {
      const big = 2n ** 62n + 7n;
      const posted = await books.post({ ...sale("big"), lines: [
        { account_id: collected.account_id, amount_minor: big },
        { account_id: payable.account_id, amount_minor: -big },
      ] });
      const stored = await store.books.getJournal(posted.journal.journal_id);
      expect(stored?.lines.map((l) => l.amount_minor)).toEqual([big, -big]);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("serialises concurrent postings into one book into one unbroken chain", async () => {
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, (_, i) => books.post(sale(`c-${i}`, BigInt(1_000 + i), 10n))),
      );
      const sequences = outcomes.map((o) => o.journal.sequence).sort((a, b) => (a < b ? -1 : 1));
      expect(sequences).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n]);
      expect(await books.verifyChain("market")).toMatchObject({ ok: true, length: 8 });
    });

    it("lets the same key race itself into exactly one journal", async () => {
      const outcomes = await Promise.all(Array.from({ length: 5 }, () => books.post(sale("same"))));
      expect(new Set(outcomes.map((o) => o.journal.journal_id)).size).toBe(1);
      expect(outcomes.filter((o) => !o.replayed).length).toBe(1);
    });

    describe("the store refuses what the service would never send", () => {
      async function draft(
        overrides: Partial<FinanceJournal> = {},
        lineAmounts: readonly [string, bigint][] = [
          [collected.account_id, 100n],
          [payable.account_id, -100n],
        ],
      ): Promise<PostedJournal> {
        const head = await store.books.headOf("market");
        const journalId = overrides.journal_id ?? randomUUID();
        const lines: FinanceJournalLine[] = lineAmounts.map(([account, amount], i) => ({
          line_id: randomUUID(),
          journal_id: journalId,
          line_no: i + 1,
          account_id: account,
          amount_minor: amount,
        }));
        const unhashed: Omit<FinanceJournal, "hash"> = {
          journal_id: journalId,
          book: "market",
          currency: "SAR",
          kind: "posting",
          idempotency_key: randomUUID(),
          request_sha256: "a".repeat(64),
          source_reference: "direct",
          settlement_reference: null,
          reverses_journal_id: null,
          reason: null,
          line_count: lines.length,
          sequence: head ? head.sequence + 1n : 1n,
          previous_journal_id: head?.journal_id ?? null,
          previous_hash: head?.hash ?? GENESIS_HASH,
          posted_at: START.toISOString(),
          ...overrides,
        };
        return { journal: { ...unhashed, hash: overrides.hash ?? journalHash(unhashed, lines) }, lines };
      }

      const insert = (repo: BooksRepository, posted: PostedJournal) =>
        store.boundary.run((scope) => repo.insertJournal(posted.journal, posted.lines, scope));

      it("refuses an unbalanced journal at commit", async () => {
        const posted = await draft({}, [[collected.account_id, 100n], [payable.account_id, -99n]]);
        expect(await errorOf(() => insert(store.books, posted))).toMatch(/is not balanced: its lines sum to 1/);
        expect(await store.books.getJournal(posted.journal.journal_id)).toBeUndefined();
      });

      it("refuses a journal whose lines fall short of its line_count", async () => {
        const posted = await draft();
        const short = { journal: { ...posted.journal, line_count: 3 }, lines: posted.lines };
        expect(await errorOf(() => insert(store.books, short))).toMatch(/has 2 lines but declares 3/);
      });

      it("refuses a line posted to another book's account", async () => {
        const move = await books.openAccount({ book: "move_pro", kind: "clearing", code: "move:clearing", currency: "SAR" });
        const posted = await draft({}, [[collected.account_id, 100n], [move.account_id, -100n]]);
        expect(await errorOf(() => insert(store.books, posted))).toMatch(/posts to an account in book move_pro, not market/);
      });

      it("refuses a broken chain link", async () => {
        await books.post(sale("head"));
        const posted = await draft({ previous_hash: "b".repeat(64) });
        expect(await errorOf(() => insert(store.books, posted))).toMatch(/previous_hash does not match its predecessor's hash/);
        const gap = await draft();
        const skipped = { ...gap, journal: { ...gap.journal, sequence: gap.journal.sequence + 1n } };
        expect(await errorOf(() => insert(store.books, skipped))).toMatch(/does not follow its predecessor's/);
      });

      it("refuses a reversal that does not mirror its original", async () => {
        const original = await books.post(sale("mirror"));
        const posted = await draft(
          { kind: "reversal", reverses_journal_id: original.journal.journal_id, reason: "partial" },
          [[collected.account_id, -100n], [payable.account_id, 100n]],
        );
        expect(await errorOf(() => insert(store.books, posted))).toMatch(/a reversal must negate every line/);
      });

      it("refuses a journal outside a transaction", async () => {
        const posted = await draft();
        expect(await errorOf(() =>
          store.books.insertJournal(posted.journal, posted.lines, { handle: null }),
        )).toMatch(/must run inside a transaction/);
      });
    });

    if (backend.name === "postgres") {
      it("refuses UPDATE and DELETE on every books table, and a line appended later", async () => {
        const posted = await books.post(sale("immutable"));
        const db = pool!;
        for (const statement of [
          ["update finance_journal set reason = 'edited' where journal_id = $1", posted.journal.journal_id],
          ["delete from finance_journal_line where journal_id = $1", posted.journal.journal_id],
          ["update finance_journal_line set amount_minor = amount_minor + 1 where journal_id = $1", posted.journal.journal_id],
          ["delete from finance_account where account_id = $1", fees.account_id],
          ["update finance_account set kind = 'tax' where account_id = $1", fees.account_id],
        ] as const) {
          expect(await errorOf(() => db.query(statement[0], [statement[1]]))).toMatch(/is append-only/);
        }
        // A line appended in a later transaction is refused on insert: every
        // free line_no is past the journal's declared line_count.
        expect(await errorOf(() => db.query(
          "insert into finance_journal_line (line_id, journal_id, line_no, account_id, amount_minor) values ($1,$2,4,$3,5)",
          [randomUUID(), posted.journal.journal_id, fees.account_id],
        ))).toMatch(/line 4 is beyond its line_count of 3/);
        expect((await books.verifyChain("market")).ok).toBe(true);
      });
    }
  });
}

describe("verifyChain on tampered rows", () => {
  it("names the first journal whose digest, link or balance no longer holds", async () => {
    const clock = new FixedClock(START);
    const store = memoryPersistence(clock);
    const books = new FinanceBooksService(store.books, store.boundary, clock);
    const a = await books.openAccount({ book: "trust", kind: "clearing", code: "trust:clearing", currency: "SAR" });
    const b = await books.openAccount({ book: "trust", kind: "fees", code: "trust:fees", currency: "SAR" });
    for (const key of ["t1", "t2", "t3"]) {
      await books.post({
        book: "trust",
        currency: "SAR",
        idempotency_key: key,
        source_reference: key,
        lines: [
          { account_id: a.account_id, amount_minor: 10n },
          { account_id: b.account_id, amount_minor: -10n },
        ],
      });
    }
    const real = await store.books.listJournals("trust");
    const tamper = (edit: (rows: PostedJournal[]) => PostedJournal[]): BooksRepository => ({
      ...store.books,
      listJournals: async () => edit(real.map((p) => ({ journal: { ...p.journal }, lines: [...p.lines] }))),
      listAccounts: (book) => store.books.listAccounts(book),
    });
    const verdict = (repo: BooksRepository) =>
      new FinanceBooksService(repo, store.boundary, clock).verifyChain("trust");

    expect(await verdict(tamper((rows) => {
      rows[1] = { ...rows[1]!, journal: { ...rows[1]!.journal, source_reference: "edited" } };
      return rows;
    }))).toMatchObject({ ok: false, sequence: 2n, problem: "hash_mismatch" });
    expect(await verdict(tamper((rows) => {
      rows[2] = { ...rows[2]!, lines: rows[2]!.lines.map((l) => ({ ...l, amount_minor: l.amount_minor * 2n })) };
      return rows;
    }))).toMatchObject({ ok: false, sequence: 3n, problem: "hash_mismatch" });
    expect(await verdict(tamper((rows) => [rows[0]!, rows[2]!]))).toMatchObject({ ok: false, sequence: 3n, problem: "sequence_gap" });
    expect(await verdict(tamper((rows) => {
      rows[1] = { ...rows[1]!, journal: { ...rows[1]!.journal, previous_hash: "c".repeat(64) } };
      return rows;
    }))).toMatchObject({ ok: false, sequence: 2n, problem: "previous_hash" });
    expect(await verdict(tamper((rows) => {
      rows[0] = { ...rows[0]!, lines: [rows[0]!.lines[0]!] };
      return rows;
    }))).toMatchObject({ ok: false, sequence: 1n, problem: "unbalanced" });
    expect((await verdict(store.books)).ok).toBe(true);
  });
});
