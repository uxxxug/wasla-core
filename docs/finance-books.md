# Finance books ledger (ADR 0029 §1–§5) — first slice

Status: **implemented in storage and service; not exposed over HTTP; no events; no production rates.**
Migration `db/migrations/0030_finance_books_ledger.sql`, module `src/modules/books/`, persistence key
`books` on both backends (`InMemoryBooksRepository`, `PgBooksRepository`).

This is the engine ADR 0029 decided: one double-entry ledger in CORE with three strictly separated
books. It is **not** the wallet ledger of ADR 0005 (`ledger_transaction` / `ledger_entry`), which is
unchanged and still backs wallets, holds and captures.

## Tables

| Table | What a row is | Key invariants (database-enforced) |
|---|---|---|
| `finance_account` | An account in one book and one currency, of one ADR 0029 §5 kind | `book` ∈ market / move_pro / trust; `kind` closed vocabulary; `code` `^[a-z0-9][a-z0-9._:-]{0,127}$`; ISO currency; unique `(book, code, currency)`; append-only |
| `finance_journal` | One posted journal | one book, one currency; `kind` posting / reversal; idempotency key unique per book; `request_sha256`; `source_reference` required, `settlement_reference` optional (ADR 0029 §3); `line_count ≥ 2`; `sequence` unique per book; hash chain; append-only |
| `finance_journal_line` | A signed amount on one account | `amount_minor bigint <> 0`; `(journal_id, line_no)` unique; append-only |

All three have row-level security enabled with no policy (deny by default, like every CORE table),
and every trigger function has its `search_path` pinned (as 0006 did for the wallet ledger).

## Triggers

| Trigger | When | Refuses |
|---|---|---|
| `finance_*_no_mutation` (×3) | BEFORE UPDATE OR DELETE | any change to a posted record; correction is a reversal |
| `finance_journal_chain` | BEFORE INSERT journal | a genesis not chained to 64 zeros; a predecessor in another book; a sequence that is not predecessor + 1; a `previous_hash` that is not the predecessor's hash |
| `finance_journal_reversal_target` | BEFORE INSERT journal | a reversal in another book/currency than its original; reversing a reversal |
| `finance_journal_line_agrees` | BEFORE INSERT line | a line whose account is in another book or currency; a `line_no` past `line_count` |
| `finance_journal_balanced`, `finance_journal_line_balanced` | deferred, at COMMIT | a journal whose line count ≠ `line_count` or whose lines do not sum to 0 |
| `finance_journal_reversal_mirrors` | deferred, at COMMIT | a reversal whose lines are not exactly the original's lines negated (multiset per account) |

`line_count` is what stops a balanced pair of lines being appended to an old journal in a later
transaction: the extra lines are refused on insert (`line_no` past `line_count`) and at commit.

## Hash chain

`hash = sha256(canonicalJournal(journal, lines))` (`src/modules/books/chain.ts`), prefix
`wasla-core/finance-journal/v1`: fixed field order, bigint as decimal strings, lines by `line_no`.
The database guarantees the links; `FinanceBooksService.verifyChain(book)` recomputes every digest,
link, sequence and balance from the stored rows and names the first journal that fails
(`sequence_gap`, `previous_link`, `previous_hash`, `hash_mismatch`, `unbalanced`).

## Service (`FinanceBooksService`)

- `openAccount` — idempotent per `(book, code, currency)`; a different kind under an existing code is refused.
- `post` — validates before writing (≥ 2 lines, bigint, non-zero, within int8, sums to 0, every account
  exists in the journal's book and currency); takes the book lock (`pg_advisory_xact_lock` on
  `finance_book:<book>`; per-book async mutex in memory); replays a repeated idempotency key with the
  same request digest, refuses it with a different one (`idempotency_conflict`).
- `reverse` — negates a posting line for line, at most once, never a reversal; requires a reason.
- `trialBalance(book)` — per currency, per account; total reported, not assumed.
- `verifyChain(book)`.
- `bookForSystem(system)` — `wasla-market → market`, `wasla-move → move_pro`, `wasla-trust → trust`
  (ADR 0029 §2). Wired to no route yet: when an HTTP surface is added the book must come from the
  credential, never the body.

Refusals are `BooksRefusal` with a closed `code`.

## Parity (B-12)

The memory backend restates every rule: 20 CHECKs in `ROW_RULES` (one recorded unprobeable:
`finance_journal_previous_hash_check`, because the chain trigger — a BEFORE trigger, which Postgres
runs ahead of CHECKs — refuses every malformed value first), 4 foreign keys, 5 uniqueness rules, 3
immediate and 3 deferred triggers, 3 exempt no-mutation triggers (the port has no update or delete).
Each is probed on both backends in the parity suites; behaviour in `tests/finance-books.test.ts`.

## Not in this slice

HTTP routes and contract changes (would touch core-v1 and the X3 vendored copy — owner window
needed); events; invoices, refunds and disputes as business objects; reconciliation; the payment
layer (Tap/Moyasar); any rate, price or fee. (The currency-exponent table, rounding modes, charge
engine and posting templates followed on 2026-12-13 — `docs/finance-charges.md`; invoices, refunds,
disputes, settlements, reconciliation and the sandbox payment layer followed in migration 0032 —
`docs/finance-documents.md`.) Migrating the wallet ledger's
history into the books is not planned here.
