# Finance documents and the payment layer (ADR 0029 §5–§8)

Migration `0032_finance_documents` adds the business facts the books' journals record, and the
sandbox-only payment-provider layer that can create some of them. Builds on migration 0030
(`docs/finance-books.md`) and the charge engine (`docs/finance-charges.md`).

Nothing here sets a price, rate, fee, commission or tax. An invoice is computed from a
`ChargeSchedule`; the engine refuses any schedule not approved by the owner in production, and every
schedule CORE ships is null and `non_production`. No real payment can be made (see "Payment layer").

## Tables

| Table | What a row is | Key rules |
|---|---|---|
| `finance_document` | an invoice, payment, refund, dispute (opened / won / lost), settlement or payout in one book | append-only; `(book, idempotency_key)` unique; one provider object `(book, provider, kind, provider_reference)` once; one journal backs at most one document; an invoice has no journal, everything else has one |
| `finance_provider_event` | one verified webhook from Tap or Moyasar, per book | append-only; `(book, provider, provider_event_id)` unique, so a redelivery is recognised |

Both tables have RLS enabled, like every CORE table.

### What the database enforces

- **One book, one currency.** A document's journal, the payment it relates to, the unwind it follows
  and the dispute it resolves are all in its book and currency (`finance_document_agrees`). A
  provider event's document is in its book and from its provider (`finance_provider_event_agrees`).
- **Never refund more than was paid.** Refunds and lost disputes of a payment form a chain: each
  `follows_document_id` the payment (first) or the previous unwind, at most one document follows any
  other (`UNIQUE (follows_document_id)`), and each carries the cumulative `unwound_minor`, which must
  equal its predecessor's plus its own amount and may not exceed the payment. The trigger reads the
  payment `FOR UPDATE`. Two concurrent refunds cannot both follow the same link, so they cannot both
  pass the cap — even if the application lock were bypassed.
- **A dispute resolves once** (`UNIQUE (resolves_document_id)`), for exactly its amount.
- **Immutable.** No UPDATE or DELETE on either table (`finance_is_append_only`, from 0030).
  Corrections are new documents (a refund) or reversing journals.

## Service (`FinanceDocumentsService`, `src/modules/books/documents-service.ts`)

Every write takes the book's lock, then replays or refuses a reused idempotency key (same request
→ the first result, `replayed: true`; different request → `idempotency_conflict`), then records the
document together with its balanced journal in one transaction. Journal keys are
`document:<document key>`.

| Operation | Journal (roles from `postings.ts`) | Refused when |
|---|---|---|
| `issueInvoice` | none — a claim, not a movement | schedule of another book; unapproved schedule in production; payee reference malformed |
| `recordPayment` | capture of the invoice's stored breakdown | amount or currency differ from the invoice; invoice already paid; provider object recorded |
| `refund` | proportional unwind of what is still standing, out of clearing | exceeds what remains; dispute open; other book |
| `openDispute` | clearing → disputes | exceeds what remains; another dispute open |
| `resolveDispute` won | disputes → clearing | already resolved |
| `resolveDispute` lost | proportional unwind, out of disputes | already resolved |
| `recordSettlement` | clearing → bank, provider fee to fees | provider object recorded |
| `recordPayout` | payee → bank | — |
| `reconcile` (read) | — | — |

Accounts are opened on first use per book and currency, with the role name as code; the payee role
posts to `payable:<payee_reference>`, or to `subscription_revenue` for a subscription invoice (Move
Pro provider subscriptions are invoices whose payee is the book itself).

Refund amounts are split across the sale's roles with `allocate` (largest-remainder, exact); the
last refund takes exactly what is left, so a full series returns every account to zero
(`tests/finance-documents.test.ts`). After a lost dispute, the money it took from `disputes` counts
as gone from clearing for later refunds.

`reconcile(book, provider, report, since?)` compares a provider's report lines with the book's
payments and refunds from that provider. It writes nothing. Every line is validated first (kind,
non-blank reference, positive int8 bigint amount, known currency, optional `status` in
`succeeded | pending | failed | voided`); a malformed line refuses the whole report with
`invalid_report` rather than being skipped. The result lists:

| Field | Meaning | Breaks `balanced` |
|---|---|---|
| `matched` | one entry per reference that appears **once**, succeeded, same amount and currency | — |
| `duplicate_in_report` | a (kind, reference) listed more than once; **none** of its lines is matched | yes |
| `missing_in_books` | succeeded at the provider, no document | yes |
| `missing_at_provider` | a document of this provider (inside `since`) the report does not list | yes |
| `amount_mismatch` | amount **or** currency differs — exact minor units, no rounding tolerance, partial amounts included; carries both currencies | yes |
| `status_mismatch` | the book holds it as succeeded, the provider reports `pending`, `failed` or `voided` | yes |
| `unsettled_at_provider` | not succeeded at the provider and not in the book — consistent, listed for the operator | no |

`report_sha256` fingerprints the canonical lines (order-independent), so a re-submitted report is
recognisable; re-submitting it yields the same answer and writes nothing. Before 2026-12-13 a
reference listed twice was pushed into `matched` twice and the report could answer `balanced:
true`; `tests/finance-documents.test.ts` now covers every case of directive §6.3.

**Who bears a refund** follows the sale: commission, fees and tax unwind in proportion. Whether
commission is returned on a refund is an owner decision; proportional is the default and is not a
rate.

## Payment layer (`src/modules/payments/`)

A unified port (`provider.ts`) with two adapters, `tap.ts` and `moyasar.ts`, and a gateway
(`gateway.ts`). Wired into the composition root behind `FinanceAccess` (see below); not on HTTP yet.

### Fail-closed switch (`config.ts`)

| `WASLA_PAYMENTS_MODE` | Effect |
|---|---|
| unset, empty, `disabled` | no provider reachable (default) |
| `sandbox` | providers reachable with **test** keys only |
| anything else (`production`, `live`, typos) | refuses to start |

Credentials are per book and provider: `WASLA_PAYMENTS_<BOOK>_<PROVIDER>_SECRET_KEY` (must be
`sk_test_…`) and, for Moyasar, `WASLA_PAYMENTS_<BOOK>_MOYASAR_WEBHOOK_SECRET`. A live key
(`sk_live_…`) anywhere under `WASLA_PAYMENTS_` refuses start-up even when payments are disabled. No
setting enables live payments: that needs real merchant accounts per book, the owner's approval, and
a reviewed code change. Error messages never echo a value.

### Webhooks

`PaymentGateway.handleWebhook(book, provider, headers, rawBody)`:

1. verify — Tap: `hashstring` header, HMAC-SHA256 keyed with the secret key over
   `x_id…x_amount…x_currency…x_gateway_reference…x_payment_reference…x_status…x_created…`, amount
   fixed to the currency's decimals ([Tap docs](https://developers.tap.company/docs/webhook));
   Moyasar: `secret_token` compared in constant time
   ([Moyasar docs](https://docs.moyasar.com/api/other/webhooks/webhook-reference)). Live objects
   are refused;
2. dedupe on `(book, provider, provider_event_id)`;
3. **re-read the object from the provider's API** — the webhook body never decides an amount or a
   status, so a validly signed but stale or altered body cannot move money;
4. apply through the documents service, keyed by provider reference (so racing redeliveries apply
   once);
5. record the event (`applied` or `ignored`, with the status read back) under the book's lock.

The provider payment must carry CORE's `wasla_invoice_id` (and `wasla_book`) metadata, which
`createCheckout` sets; a payment naming another book is ignored.

### Wire formats

- Tap amounts are decimal major units; Moyasar's are integer minor units. Both are converted with the
  currency-exponent table, never floating point. Moyasar takes JSON integers, so an amount past
  2^53 − 1 is refused before the call.
- Moyasar has no refund objects: a refund is named `<payment>:refunded:<cumulative>`, the same name
  whether CORE learns of it from its own refund call or from a `payment_refunded` event, so it is
  booked once.

### Known limits

- Two concurrent `gateway.refund` calls with the **same** new idempotency key can both reach the
  provider before either is recorded; the books record one, and reconciliation reports the other as
  `missing_in_books`. Neither provider's refund call is made idempotent by CORE's key.
- Settlement reports are not fetched from the providers; `recordSettlement` and `reconcile` take
  the report as input.

## Composition root (`src/app.ts`, `src/modules/payments/finance-access.ts`)

`createCoreApp` builds one `FinanceBooksService`, one `FinanceDocumentsService` and one
`PaymentGateway` on the same persistence bundle and transaction boundary as every other module, and
exposes them behind `app.finance` (`FinanceAccess`), the only surface a request adapter may call:

| Rule | How |
|---|---|
| The credential names the book | role `service` + `service_name` ∈ {`wasla-market`→`market`, `wasla-move`→`move_pro`, `wasla-trust`→`trust`} (`BOOK_FOR_SYSTEM`); anything else is `forbidden`; no input carries a book |
| Books never see each other | another book's document answers `not_found`, exactly like a missing one |
| Documents, not journals | no arbitrary journal posting is reachable; the books service only for trial balance and chain verification |
| Pricing mode is the deployment's | `chargeMode` option, `production` by default (refuses unapproved schedules: `forbidden`/`unapproved_in_production`) |
| Payments default off | `options.payments` (from `parsePaymentsConfig(env)` in `startHttp`), `disabled` when absent; live keys and unknown modes refuse start-up before the listener binds |
| Graceful degradation | with payments disabled or a (book, provider) unconfigured, provider operations answer `unavailable` (503, retryable) before any network call; documents, reads and `reconcile` keep working |
| One provider object, one layer | a provider-taken payment cannot be refunded by `recordRefund` (`invalid_request`/`provider_payment`); the legacy wallet ledger (`MoneyService`, `move.payment.provider_*`) is neither read nor written |

Domain refusals are mapped to the platform vocabulary with the domain code in `details.reason`
(`financeError`). HTTP routes and their OpenAPI contract are the next slice; the webhook entry point
(`handleWebhook(book, provider, headers, rawBody)`) is ready for an anonymous, signature-verified
route.

## Parity (B-12)

The memory backend restates every rule: 23 CHECKs, 5 foreign keys (all NO ACTION), 6 uniqueness
rules, 2 immediate agreement triggers and 2 exempt no-mutation triggers. Each is probed on both
backends in the parity suites.

## Verification

- `tests/finance-documents.test.ts` — both backends: capture amounts, refund series to zero,
  concurrent refunds (one passes), same-key races, disputes won/lost, settlement and payout,
  reconciliation, book separation, subscription invoices, production refusal, amounts past 2^53, and
  the store's own refusals.
- `tests/payments-providers.test.ts` — config fail-closed cases; Tap hashstring against the
  documented string (SAR and KWD); Moyasar secret; the gateway against in-process fakes of both APIs
  (no network): checkout amounts, forged-amount webhook, duplicate and racing redeliveries, refund
  once per key, cumulative Moyasar refunds, wrong-book metadata.
- `tests/finance-composition-root.test.ts` — both backends, through `createCoreApp`: book from the
  credential and refusal of everything else, book separation, production pricing by default,
  graceful degradation with payments disabled, idempotency including concurrent same-key writes,
  sandbox webhook verified per (book, provider), provider refund once per key and never past the
  payment, nothing recorded on provider error/failed/pending, and `startHttp` refusing live keys and
  unknown modes.
