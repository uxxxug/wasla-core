# ADR 0029 — One ledger engine, separated domain books, one payment layer

**Status:** accepted (owner master execution directive, 2026-12-12)
**Date:** 2026-12-12
**Deciders:** owner · architecture
**Supersedes:** the reading of ADR 0005 "money is owned entirely by CORE". CORE
keeps the engine and the storage; ownership of the money moves to the product
whose book it is. ADR 0005's mechanics (balanced append-only ledger, holds,
captures, refunds, expiry) stay valid and are reused.
**Resolves:** owner decisions D-1 (Move transitional money) and D-8 (payment
provider) in `docs/architecture/stage-0/OPEN_WORK_REGISTER.md`; unblocks O-12.

## Context

The owner decided that WASLA Market and WASLA Trust money is independent from
WASLA Move Pro money, that Move Pro runs a subscription model for its providers,
and that payments go through Tap and Moyasar behind one extensible layer. The
directive also forbids duplicating central services. Two shapes were possible:

- **(a) Per-product ledgers**, each repository building its own double-entry
  engine. Rejected: three implementations of the same invariants (balance,
  immutability, reversals, idempotency, reconciliation), three audit surfaces,
  and three Tap/Moyasar integrations — exactly the duplication the directive forbids.
- **(b) One engine in CORE with strictly separated books.** Chosen.

## Decision

1. **Books.** Every finance account belongs to exactly one book: `market`,
   `move_pro` or `trust` (extensible by migration, never by request). A book is
   the money of one product.
2. **The caller's credential names the book.** As with account links (ADR 0027),
   the book is derived from the service credential (`wasla-market` → `market`,
   `wasla-move` → `move_pro`, `wasla-trust` → `trust`); a request body cannot
   name another book. One product can never read or post into another's book.
3. **No entry spans books.** The database refuses a journal whose lines touch
   accounts of two books or two currencies. Money that crosses products (e.g. a
   Move Pro delivery for a Market order) is settled by two journals, one in each
   book, linked by a shared `settlement_reference`.
4. **Double entry, for real.** Journals are balanced per currency or refused;
   amounts are integer minor units stored as `bigint` and carried as decimal
   strings over HTTP (never floating point); currency exponent comes from the
   currency table (SAR 2, KWD/BHD/OMR 3 …); rounding is half-even and explicit.
   Posted journals are immutable (trigger-enforced); corrections are documented
   reversing journals that point at the original; every journal carries an
   idempotency key unique per book and a source reference to the business
   transaction; a hash chain per book makes tampering evident.
5. **Account kinds** separate `collected`, `payable`, `pending`, `fees`, `tax`,
   `commission`, `subscription_revenue`, `refunds`, `discounts`, `disputes`,
   `clearing` and `provider_payable`, per book and currency.
6. **Policies are configuration, not code**: commission policies (percentage,
   fixed, tiered, combined), plans and subscriptions, fixed + variable fees,
   discounts, and tax per country. Every value shipped in this repository is
   marked `non_production` and no production policy can be activated without an
   owner approval record. No rate is invented: missing values stay empty and the
   engine refuses to compute with an unapproved policy in production mode.
7. **Payment layer in CORE.** A provider interface with Tap and Moyasar adapters,
   one payment state machine (initiated → authorized → captured / partially
   refunded / refunded / voided / failed / disputed), webhook signature
   verification, de-duplication, out-of-order handling, and **status verification
   with the provider's API before any state change** — a webhook alone never
   moves an order or subscription. Merchant accounts are configured per book
   (Market's merchant account is not Move Pro's). Credentials come from the
   environment/secret store only.
8. **Move Pro's existing Tap/Moyasar code** (driver subscription payments,
   provider refunds) is transitional: it keeps running until the CORE layer is
   proven in sandbox, then Move Pro migrates behind a flag. CORE ports its
   proven logic rather than writing a third copy.

## Consequences

- New tables live beside the existing wallet/ledger (migrations are additive;
  the existing `ledger_*` tables are not dropped).
- Market and Trust stay independent from Move Pro money by construction, and an
  auditor can produce each book's trial balance alone.
- No production payment is possible until the owner supplies real merchant
  accounts per book and approves activation; sandbox is the default.

## Implementation status

- 2026-12-13 — §1–§5 first slice: migration 0030 (`finance_account`, `finance_journal`,
  `finance_journal_line`), `src/modules/books/`, both backends, parity-gated. Balanced,
  single-book/single-currency, append-only journals, mirrored reversals, idempotency per book and a
  per-book hash chain are database-enforced. Not exposed over HTTP yet. See `docs/finance-books.md`.
- §6 policies: `src/modules/money/policy-engine.ts` (non_production only).
- 2026-12-13 — §6 charge engine: currency-exponent table, named rounding modes, a configurable
  schedule (discounts, fixed + variable fees, inclusive/exclusive tax, fixed/rate/tiered commission,
  payee fees) with a proven conservation identity, and balanced posting templates (capture,
  proportional refund series, dispute, settlement, payout). No migration; every shipped template is
  null and non_production. See `docs/finance-charges.md`.
- 2026-12-13 — §5–§8 documents and payment layer: migration 0032 (`finance_document`,
  `finance_provider_event`): invoices, payments, refunds (DB-capped refund chain), disputes,
  settlements, payouts, reconciliation; a unified provider port with Tap and Moyasar adapters,
  sandbox-only behind `WASLA_PAYMENTS_MODE` (fail-closed; live keys refuse start-up); webhooks
  verified, deduplicated and re-read from the provider API. Not exposed over HTTP yet. See
  `docs/finance-documents.md`.

## Not decided here

- The actual commission rates, plan prices, fees and tax registration — owner.
- Which bank accounts settle which book — owner (needs real merchant accounts).
- 2026-12-13 — composition root (PR #135, stacked on #134): `createCoreApp` builds
  `FinanceBooksService`, `FinanceDocumentsService` and the payment gateway and exposes them only through
  `app.finance` (`src/modules/payments/finance-access.ts`): the service credential names the book
  (`BOOK_FOR_SYSTEM`), other callers are `forbidden`, pricing defaults to `production` mode, payments
  default to `disabled` and `startHttp` refuses live configuration. Still not exposed over HTTP.
