# Finance policies — configuration with provenance (ADR 0029 §6)

ADR 0029 splits one ledger engine into separate product books and makes every
rate a decision, not a constant: commission, fees, discounts, tax per country and
subscription plan prices are **configuration**. This document describes the
policy layer that enforces the part of §6 CORE can enforce without a contract
change: no invented rate, every shipped value marked `non_production`, and an
engine that refuses to compute with an unapproved policy in production mode.

The layer is internal. It adds no HTTP route, no event and no contract, because
the finance surface is held by the X3 contract-governance issue. It changes no
database schema. Code: `src/modules/money/policy.ts` (types, provenance and the
shipped templates) and `src/modules/money/policy-engine.ts` (computation and
refusal). Tests: `tests/finance-policies.test.ts`.

## Provenance

Every policy carries a `PolicyProvenance`:

| Field | Meaning |
| --- | --- |
| `status` | `non_production` (the only status this repository may ship) or `approved` |
| `source` | where the value came from; required and non-empty for every policy |
| `approved_by` | the approver; required, non-empty, only when `approved` |
| `approval_reference` | the owner decision record; required when `approved` |
| `approved_at` | an ISO timestamp; required and parseable when `approved` |
| `note` | optional context |

A policy that claims `approved` without a complete approver, reference and
timestamp is refused as `incomplete_approval`. Approval is a record, not a flag,
and a malformed claim is not an approval.

## Values are unknown, not zero

A rate or price that is not decided is `null`. `null` means **unknown**, and the
engine refuses to compute with it in every mode — `missing_rate`. A real `0` is a
value and computes normally. This is the difference between "the owner decided
the fee is zero" and "nobody has decided the fee", and collapsing the two is how
an invented rate gets into a ledger.

`SHIPPED_POLICY_TEMPLATES` contains one template for each supported shape. Every
numeric field is `null`, every provenance is `non_production` with source
`shipped-template`, and a test walks the whole structure and asserts it contains
no number at all. The owner decides the actual commission rates, plan prices,
fees and tax registrations (ADR 0029, "Not decided here").

## What the engine computes

Amounts are integer minor units and rates are integer basis points (1 bp =
0.01%); no floating-point value enters a money decision. Basis-point products are
rounded half-even, explicitly, in `applyRateBps`.

| Kind | Computation |
| --- | --- |
| `commission_percentage` | base × `rate_bps` ÷ 10,000 |
| `commission_fixed` | `fixed_minor` |
| `commission_combined` | rounded percentage + `fixed_minor` |
| `commission_tiered` | the tier whose inclusive `up_to_minor` contains the base sets the rate for the whole base; `null` is the final open band |
| `fee` | `fixed_minor` + base × `variable_bps` ÷ 10,000 |
| `discount_percentage` | base × `rate_bps` ÷ 10,000 |
| `discount_fixed` | `fixed_minor` |
| `tax` | base × `rate_bps` ÷ 10,000 for a named country |
| `plan` | `price_minor` |

The banded reading of a tiered commission is stated here because ADR 0029 names
"tiered" without defining the band arithmetic. Every shipped tiered template is
empty, so no owner rate depends on this reading yet; the owner can change it
before a real value is entered.

## Exact range

Every computation runs in `BigInt` — the basis-point product, the half-even
rounding, and the `fixed + variable` sum of a fee or combined commission — and
crosses back to a `number` in exactly one place, `toSafeMinor`. A result whose
magnitude exceeds `Number.MAX_SAFE_INTEGER` (2^53 − 1) is refused as
`amount_out_of_range`; it is never converted, because `Number(bigint)` above that
bound silently rounds to a *different* amount of money. A zero result is always
`0`, never `-0`.

Callers that combine several results (base + fee + tax − discount) must use the
exported `sumMinor(parts)`, which adds exactly in `BigInt`, refuses any part that
is not a safe-integer `number`, and refuses a total outside the safe range. Plain
`+` on two safe amounts can already leave the safe range.

Inputs are checked by type as well as value: a string, `bigint`, boolean or
object where a number is expected is refused rather than coerced. Boundary
cases are pinned in `tests/finance-policy-boundaries.test.ts`.

## Refusals

Every refusal is a `PolicyError` with a stable `reason`, so a caller can branch
on it and a test can assert it.

| Reason | When |
| --- | --- |
| `unapproved_in_production` | production mode and the provenance is not `approved` |
| `incomplete_approval` | provenance claims `approved` without a complete record |
| `invalid_provenance` | no provenance, unknown status, empty source, invalid country |
| `missing_rate` | a required rate, fixed amount, price or the tiering is `null` |
| `invalid_amount` | an input amount is not a `number`, negative, not an integer, NaN/Infinity, or beyond the safe range |
| `amount_out_of_range` | the computed result (or a `sumMinor` total) is outside ±`Number.MAX_SAFE_INTEGER` |
| `invalid_rate` | a rate is not a `number`, negative, not an integer, NaN/Infinity, or beyond the safe range |
| `unknown_book` | the policy names a book outside `market`, `move_pro`, `trust` |
| `unknown_policy_kind` | the runtime kind is not one this engine computes |
| `invalid_tiering` | empty tiers, non-increasing bounds, an open band that is not last, or no band covers the base |

Production additionally accepts only a complete approval record; sandbox will
compute a known `non_production` value and return a result whose provenance says
`non_production`, so a simulated number can never be mistaken for an approved
one.

## Not implemented in this slice

The rest of ADR 0029 remains open and is **not** claimed here:

- the book dimension on the ledger and account model, and the database refusing
  a journal whose lines span two books or two currencies (a schema-wide change
  touching migrations, parity probes, every fixture that builds ledger rows, and
  the credential-to-book derivation) — not attempted in this slice;
- the payment provider layer (Tap, Moyasar), its state machine and webhook
  verification;
- any activation of a production policy, which needs an owner approval record
  and real merchant accounts per book.

Any HTTP-visible policy field is **blocked** by the X3 contract-governance issue
and is not added here.
