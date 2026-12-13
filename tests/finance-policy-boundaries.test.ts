/**
 * Boundary tests for the finance policy engine's arithmetic (ADR 0029 §4, §6).
 *
 * The defect these pin down: `applyRateBps` computed exactly in `BigInt` and
 * then converted with `Number(...)` without checking the range, so a result
 * above `Number.MAX_SAFE_INTEGER` silently became a *different* amount. The
 * same was true of `fixed + variable` (fee, combined commission), which added
 * two `number`s. Every case below was chosen so that the old code returned a
 * wrong number rather than refusing.
 */
import { describe, expect, it } from "vitest";
import { FinancePolicyEngine, sumMinor } from "../src/modules/money/policy-engine.js";
import {
  PolicyError,
  approvedProvenance,
  nonProduction,
  type CommissionCombinedPolicy,
  type CommissionPercentagePolicy,
  type CommissionTieredPolicy,
  type DiscountFixedPolicy,
  type FeePolicy,
  type PlanPolicy,
  type TaxPolicy,
} from "../src/modules/money/policy.js";

const MAX = Number.MAX_SAFE_INTEGER; // 9_007_199_254_740_991
const sandbox = new FinancePolicyEngine("sandbox");
const production = new FinancePolicyEngine("production");

function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof PolicyError) return error.reason;
    throw error;
  }
  throw new Error("expected the engine to refuse, but it computed a value");
}

const percentage = (rate: unknown): CommissionPercentagePolicy => ({
  kind: "commission_percentage",
  policy_id: "b-pct",
  book: "market",
  rate_bps: rate as number,
  provenance: nonProduction("test-fixture"),
});
const combined = (rate: unknown, fixed: unknown): CommissionCombinedPolicy => ({
  kind: "commission_combined",
  policy_id: "b-combined",
  book: "market",
  rate_bps: rate as number,
  fixed_minor: fixed as number,
  provenance: nonProduction("test-fixture"),
});
const fee = (fixed: unknown, variable: unknown): FeePolicy => ({
  kind: "fee",
  policy_id: "b-fee",
  book: "market",
  fixed_minor: fixed as number,
  variable_bps: variable as number,
  provenance: nonProduction("test-fixture"),
});
const tax = (rate: unknown): TaxPolicy => ({
  kind: "tax",
  policy_id: "b-tax",
  book: "market",
  country_code: "SA",
  rate_bps: rate as number,
  provenance: nonProduction("test-fixture"),
});
const fixedDiscount = (fixed: unknown): DiscountFixedPolicy => ({
  kind: "discount_fixed",
  policy_id: "b-disc",
  book: "market",
  fixed_minor: fixed as number,
  provenance: nonProduction("test-fixture"),
});
const plan = (price: unknown): PlanPolicy => ({
  kind: "plan",
  policy_id: "b-plan",
  book: "move_pro",
  plan_id: "b-plan",
  interval: "month",
  price_minor: price as number,
  currency: "SAR",
  provenance: nonProduction("test-fixture"),
});

describe("results above Number.MAX_SAFE_INTEGER are refused, not rounded", () => {
  it("computes exactly at the maximum base with a rate of 100%", () => {
    expect(sandbox.commission(percentage(10_000), MAX).amount_minor).toBe(MAX);
  });

  it("computes exactly at the maximum base with a 1 bp rate (half-even on the remainder)", () => {
    // 9_007_199_254_740_991 / 10_000 = 900_719_925_474.0991 -> 900_719_925_474
    expect(sandbox.commission(percentage(1), MAX).amount_minor).toBe(900_719_925_474);
  });

  it("refuses max base x rate just above 100% (the old code returned an inexact double)", () => {
    // Exact: 9_008_100_ ... ; Number() of that is not the exact value.
    const exact = (BigInt(MAX) * 10_001n) / 10_000n;
    expect(Number.isSafeInteger(Number(exact))).toBe(false);
    expect(reasonOf(() => sandbox.commission(percentage(10_001), MAX))).toBe("amount_out_of_range");
  });

  it("refuses a maximum rate on a small base when the product leaves the safe range", () => {
    expect(reasonOf(() => sandbox.commission(percentage(MAX), 20_000))).toBe("amount_out_of_range");
    // ... but computes exactly when the product stays inside it.
    expect(sandbox.commission(percentage(MAX), 10_000).amount_minor).toBe(MAX);
    expect(sandbox.commission(percentage(MAX), 1).amount_minor).toBe(900_719_925_474);
  });

  it("refuses max base x max rate", () => {
    expect(reasonOf(() => sandbox.commission(percentage(MAX), MAX))).toBe("amount_out_of_range");
    expect(reasonOf(() => sandbox.tax(tax(MAX), MAX))).toBe("amount_out_of_range");
    expect(reasonOf(() => sandbox.fee(fee(0, MAX), MAX))).toBe("amount_out_of_range");
  });

  it("refuses a tiered commission whose band rate overflows", () => {
    const tiered: CommissionTieredPolicy = {
      kind: "commission_tiered",
      policy_id: "b-tier",
      book: "trust",
      tiers: [{ up_to_minor: null, rate_bps: 20_000 }],
      provenance: nonProduction("test-fixture"),
    };
    expect(reasonOf(() => sandbox.commission(tiered, MAX))).toBe("amount_out_of_range");
  });
});

describe("fixed + variable is summed exactly", () => {
  it("computes a fee that lands exactly on MAX", () => {
    // variable: 10_000 * 100% = 10_000; fixed MAX - 10_000.
    expect(sandbox.fee(fee(MAX - 10_000, 10_000), 10_000).amount_minor).toBe(MAX);
  });

  it("refuses a fee one minor unit past MAX (the old number addition returned MAX + 1 as a double)", () => {
    expect(reasonOf(() => sandbox.fee(fee(MAX - 9_999, 10_000), 10_000))).toBe("amount_out_of_range");
  });

  it("refuses fixed MAX plus any positive variable part", () => {
    expect(reasonOf(() => sandbox.fee(fee(MAX, 1), 10_000))).toBe("amount_out_of_range");
    expect(reasonOf(() => sandbox.commission(combined(1, MAX), 10_000))).toBe("amount_out_of_range");
  });

  it("accepts fixed MAX with a variable part that rounds to zero", () => {
    // 1 * 1bp = 0.0001 -> 0
    expect(sandbox.fee(fee(MAX, 1), 1).amount_minor).toBe(MAX);
    expect(sandbox.commission(combined(0, MAX), MAX).amount_minor).toBe(MAX);
  });
});

describe("sumMinor: fees + taxes + commission combined exactly", () => {
  it("adds computed parts exactly", () => {
    const f = sandbox.fee(fee(100, 250), 10_000).amount_minor; // 100 + 250 = 350
    const t = sandbox.tax(tax(1_500), 10_000).amount_minor; // 1_500
    expect(sumMinor([10_000, f, t])).toBe(11_850);
  });

  it("refuses a sum of individually safe parts that leaves the safe range", () => {
    const f = sandbox.fee(fee(MAX - 1, 0), 1).amount_minor;
    const t = sandbox.tax(tax(10_000), 2).amount_minor; // 2
    expect(f + t).toBe(MAX + 1); // what plain addition yields, silently inexact territory
    expect(reasonOf(() => sumMinor([f, t]))).toBe("amount_out_of_range");
    expect(reasonOf(() => sumMinor([MAX, MAX, MAX]))).toBe("amount_out_of_range");
  });

  it("accepts negative parts (a discount) and refuses a total below -MAX", () => {
    expect(sumMinor([1_000, -sandbox.discount(fixedDiscount(300), 1_000).amount_minor])).toBe(700);
    expect(sumMinor([MAX, 1, -1])).toBe(MAX);
    expect(reasonOf(() => sumMinor([-MAX, -1]))).toBe("amount_out_of_range");
  });

  it("refuses parts that are not safe integer numbers", () => {
    for (const bad of [Number.NaN, Infinity, -Infinity, 1.5, MAX + 1, 2 ** 53, "1", 1n, null, undefined]) {
      expect(reasonOf(() => sumMinor([1, bad as number]))).toBe("invalid_amount");
    }
  });

  it("returns 0 (not -0) for an empty or cancelling sum", () => {
    expect(Object.is(sumMinor([]), 0)).toBe(true);
    expect(Object.is(sumMinor([-0]), 0)).toBe(true);
    expect(Object.is(sumMinor([5, -5]), 0)).toBe(true);
  });
});

describe("half-even rounding at the tie and either side of it", () => {
  const cases: Array<[base: number, rate: number, expected: number]> = [
    [1, 5_000, 0], // 0.5 -> 0 (even)
    [3, 5_000, 2], // 1.5 -> 2 (even)
    [5, 5_000, 2], // 2.5 -> 2 (even)
    [7, 5_000, 4], // 3.5 -> 4
    [1, 4_999, 0], // 0.4999 -> 0
    [1, 5_001, 1], // 0.5001 -> 1
    [25, 200, 0], // 0.5 -> 0
    [75, 200, 2], // 1.5 -> 2
    [125, 200, 2], // 2.5 -> 2
    [10_005, 1, 1], // 1.0005 -> 1
    [15_000, 1, 2], // 1.5 -> 2
    [25_000, 1, 2], // 2.5 -> 2
    [MAX, 5_000, 4_503_599_627_370_496], // 4503599627370495.5 -> ...496 (even)
    [MAX - 2, 5_000, 4_503_599_627_370_494], // ...494.5 -> ...494 (even)
  ];
  for (const [base, rate, expected] of cases) {
    it(`${base} x ${rate} bp = ${expected}`, () => {
      expect(sandbox.commission(percentage(rate), base).amount_minor).toBe(expected);
      expect(sandbox.tax(tax(rate), base).amount_minor).toBe(expected);
    });
  }
});

describe("inputs that are not non-negative safe integers are refused", () => {
  const badNumbers = [-1, -MAX, Number.NaN, Infinity, -Infinity, 0.5, 1.000001, MAX + 1, 2 ** 53, 1e21, Number.MIN_VALUE];
  const badTypes = ["100", "", "1e3", 100n, true, {}, [], undefined];

  it("refuses bad base amounts", () => {
    for (const bad of [...badNumbers, ...badTypes]) {
      expect(reasonOf(() => sandbox.commission(percentage(100), bad as number))).toBe("invalid_amount");
      expect(reasonOf(() => sandbox.fee(fee(0, 100), bad as number))).toBe("invalid_amount");
      expect(reasonOf(() => sandbox.tax(tax(100), bad as number))).toBe("invalid_amount");
    }
  });

  it("refuses bad rates", () => {
    for (const bad of [...badNumbers, ...badTypes]) {
      expect(reasonOf(() => sandbox.commission(percentage(bad), 100))).toBe("invalid_rate");
      expect(reasonOf(() => sandbox.fee(fee(0, bad), 100))).toBe("invalid_rate");
      expect(reasonOf(() => sandbox.tax(tax(bad), 100))).toBe("invalid_rate");
    }
  });

  it("refuses bad fixed amounts and prices", () => {
    for (const bad of [...badNumbers, ...badTypes]) {
      expect(reasonOf(() => sandbox.fee(fee(bad, 0), 100))).toBe("invalid_amount");
      expect(reasonOf(() => sandbox.discount(fixedDiscount(bad), 100))).toBe("invalid_amount");
      expect(reasonOf(() => sandbox.planPrice(plan(bad)))).toBe("invalid_amount");
    }
  });

  it("treats null as unknown (missing_rate), never as zero", () => {
    expect(reasonOf(() => sandbox.commission(percentage(null), 100))).toBe("missing_rate");
    expect(reasonOf(() => sandbox.fee(fee(null, 0), 100))).toBe("missing_rate");
    expect(reasonOf(() => sandbox.planPrice(plan(null)))).toBe("missing_rate");
  });

  it("normalises -0 inputs to a plain 0 result", () => {
    expect(Object.is(sandbox.commission(percentage(-0), 100).amount_minor, 0)).toBe(true);
    expect(Object.is(sandbox.discount(fixedDiscount(-0), 100).amount_minor, 0)).toBe(true);
    expect(Object.is(sandbox.planPrice(plan(-0)).amount_minor, 0)).toBe(true);
    expect(Object.is(sandbox.commission(percentage(100), -0).amount_minor, 0)).toBe(true);
  });

  it("refuses a bad tier bound type", () => {
    const tiered: CommissionTieredPolicy = {
      kind: "commission_tiered",
      policy_id: "b-tier",
      book: "trust",
      tiers: [{ up_to_minor: "100" as unknown as number, rate_bps: 1 }, { up_to_minor: null, rate_bps: 2 }],
      provenance: nonProduction("test-fixture"),
    };
    expect(reasonOf(() => sandbox.commission(tiered, 50))).toBe("invalid_tiering");
  });
});

describe("range checks do not weaken the production refusal", () => {
  it("refuses an unapproved policy in production before any arithmetic, even if it would overflow", () => {
    expect(reasonOf(() => production.commission(percentage(MAX), MAX))).toBe("unapproved_in_production");
  });

  it("an approved policy in production is still range-checked", () => {
    const approved: CommissionPercentagePolicy = {
      ...percentage(20_000),
      provenance: approvedProvenance({
        source: "test-fixture",
        approved_by: "test-approver",
        approval_reference: "TEST-ONLY",
        approved_at: "2026-12-12T00:00:00.000Z",
      }),
    };
    expect(reasonOf(() => production.commission(approved, MAX))).toBe("amount_out_of_range");
    expect(production.commission(approved, 100).amount_minor).toBe(200);
  });
});

describe("a discount never exceeds its base", () => {
  const percentDiscount = (rate: unknown) => ({
    kind: "discount_percentage" as const,
    policy_id: "b-disc-pct",
    book: "market" as const,
    rate_bps: rate as number,
    provenance: nonProduction("test-fixture"),
  });

  it("refuses a fixed discount larger than the base (it used to return 5000 off a base of 1000)", () => {
    expect(reasonOf(() => sandbox.discount(fixedDiscount(5_000), 1_000))).toBe("discount_exceeds_base");
    expect(reasonOf(() => sandbox.discount(fixedDiscount(1), 0))).toBe("discount_exceeds_base");
  });

  it("refuses a percentage discount above 100% (it used to return 2500 off a base of 1000)", () => {
    expect(reasonOf(() => sandbox.discount(percentDiscount(25_000), 1_000))).toBe("discount_exceeds_base");
    expect(reasonOf(() => sandbox.discount(percentDiscount(10_001), 10_000))).toBe("discount_exceeds_base");
  });

  it("accepts a discount exactly equal to the base, and the remainder is zero", () => {
    expect(sandbox.discount(fixedDiscount(1_000), 1_000).amount_minor).toBe(1_000);
    expect(sandbox.discount(percentDiscount(10_000), MAX).amount_minor).toBe(MAX);
    expect(sumMinor([1_000, -sandbox.discount(fixedDiscount(1_000), 1_000).amount_minor])).toBe(0);
  });

  it("does not refuse a rate above 100% that rounds back to the base (half-even)", () => {
    // 1 x 10_001 bp = 1.0001, rounds to 1: equal to the base, so it is allowed.
    expect(sandbox.discount(percentDiscount(10_001), 1).amount_minor).toBe(1);
  });

  it("checks the base before the range: an out-of-range discount is still refused as exceeding its base", () => {
    expect(reasonOf(() => sandbox.discount(percentDiscount(MAX), MAX))).toBe("discount_exceeds_base");
  });

  it("keeps the production refusal first", () => {
    const production = new FinancePolicyEngine("production");
    expect(reasonOf(() => production.discount(fixedDiscount(5_000), 1_000))).toBe("unapproved_in_production");
  });
});
