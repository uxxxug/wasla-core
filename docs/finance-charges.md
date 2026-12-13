# Finance charges — currency, rounding, the charge engine and posting templates (ADR 0029 §6)

Pure, backend-independent code in `src/modules/books/` that turns a sale into a balanced books
posting. Nothing here stores anything; postings go through `FinanceBooksService.post`
(`docs/finance-books.md`). **No price, rate, fee, commission or tax value in this repository is
approved.** Every shipped schedule template is all-`null` and `non_production`; the tests use
fixtures.

## Currency (`currency.ts`)

`CURRENCY_EXPONENTS` is the closed table of minor-unit exponents (ISO 4217): SAR, AED, QAR, EGP, USD,
EUR, GBP → 2; KWD, BHD, OMR, JOD, IQD, LYD, TND → 3; JPY, KRW → 0. An unknown currency is refused
(`unknown_currency`), never defaulted to 2.

- `parseMajor("12.345", "KWD")` → `12345n`; extra decimals are refused (`too_many_decimals`), never
  rounded away silently.
- `formatMinor(12345n, "KWD")` → `"12.345"`.
- `parseMinorText` reads a Postgres `int8` text and refuses anything outside `int8`.

## Rounding (`rounding.ts`)

Every division names its mode: `half_even` (default for rates), `half_up`, `half_down`, `down`
(toward zero), `up` (away from zero), `floor`, `ceiling`. All arithmetic is `bigint`; it is exact past
`Number.MAX_SAFE_INTEGER`.

- `divideRounded(n, d, mode)`, `applyBps(amount, bps, mode)`, `prorate(amount, part, whole, mode)`.
- `allocate(total, weights)` — largest-remainder split: the parts always sum to `total`, ties go to
  the earlier weight, so it is deterministic.

## The charge engine (`charges.ts`)

A `ChargeSchedule` belongs to one book and one currency and carries the policy engine's provenance
(`non_production` or `production` + approval record; `assertUsable` from `money/policy-engine.ts` is
reused, so production use without an approval is refused exactly as for policies). Components each
have `fixed_minor`, `rate_bps` and an explicit `rounding`:

1. **Discounts**, sequential, each on what remains; `funded_by` `payee` or `platform`. A discount
   never exceeds its base (#125 rule, `discount_exceeds_base`).
2. **Customer fees** on the discounted price; each may be taxable.
3. **Tax** — `exclusive` (added) or `inclusive` (carved out of price and taxable fees);
   `applies_to_platform_charges` also taxes commission and payee fees.
4. **Commission** — fixed + rate, or rate tiers; optionally taxable.
5. **Payee fees** (e.g. a processing fee recharged to the payee).

`computeCharge(schedule, base, mode)` returns a `ChargeBreakdown` and proves the identity

```
customer_total + platform_discount = payee_net + commission + fees + tax
```

(`assertConserved`). The whole schedule is validated before any arithmetic — an unknown rounding
mode or a `null` (undecided) value anywhere refuses every base, not just the bases that reach that
stage. Amounts outside `int8` / above `MAX_SAFE_INTEGER` are refused (`amount_out_of_range`). Refusals
are `ChargeRefusal` with a closed `code`.

## Posting templates (`postings.ts`)

Roles: `clearing` (provider holds it), `collected` (bank), `payee`, `commission`, `fees`, `tax`,
`discounts`, `refunds`, `disputes`. Every template returns balanced role lines (`settle` proves it);
`bindAccounts` maps roles to the book's account ids.

- `captureLines(breakdown)` — the sale.
- `unwindLines(remaining, amount, source, holder)` — partial or full refund, or lost dispute; splits
  proportionally against what is still standing (`standing(capture, ...refunds)`), so any series of
  partial refunds lands exactly on the full amount, with no unit refunded twice.
- `disputeOpenedLines`, `settlementLines(gross, providerFee)`, `payoutLines`.

Proportional unwinding (commission comes back with a refund) is the neutral default, not a commercial
decision; who bears a refund is an owner decision.

## Verification

`tests/finance-charges.test.ts`: a hand-computed example, inclusive-tax split, tiers, refusals,
production approval, `MAX_SAFE_INTEGER`/`int8` bounds, a seeded 2000-case conservation fuzz, a partial
refund-series fuzz, and on memory **and** PostgreSQL: capture + refunds leave a zero trial balance,
cross-book accounts are refused, and 8 concurrent retries with one idempotency key yield one journal.
