import { describe, expect, it } from "vitest";
import { FinancePolicyEngine } from "../src/modules/money/policy-engine.js";
import {
  PolicyError,
  SHIPPED_POLICY_TEMPLATES,
  approvedProvenance,
  nonProduction,
  type AnyFinancePolicy,
  type CommissionPercentagePolicy,
  type CommissionPolicy,
  type CommissionTieredPolicy,
  type FeePolicy,
  type PlanPolicy,
  type TaxPolicy,
} from "../src/modules/money/policy.js";

const HOUR = "2026-12-12T00:00:00.000Z";

function reasonOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof PolicyError) return error.reason;
    throw error;
  }
  throw new Error("expected the engine to refuse, but it computed a value");
}

/** Every number anywhere in a value, so "no invented rate" is proved, not claimed. */
function numbersIn(value: unknown, found: number[] = []): number[] {
  if (typeof value === "number") {
    found.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) numbersIn(item, found);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) numbersIn(item, found);
  }
  return found;
}

/** Drives a shipped template through the method its kind belongs to. */
function compute(engine: FinancePolicyEngine, policy: AnyFinancePolicy): unknown {
  switch (policy.kind) {
    case "commission_percentage":
    case "commission_fixed":
    case "commission_tiered":
    case "commission_combined":
      return engine.commission(policy, 10_000);
    case "fee":
      return engine.fee(policy, 10_000);
    case "discount_percentage":
    case "discount_fixed":
      return engine.discount(policy, 10_000);
    case "tax":
      return engine.tax(policy, 10_000);
    case "plan":
      return engine.planPrice(policy);
  }
}

function percentage(rateBps: number | null): CommissionPercentagePolicy {
  return {
    kind: "commission_percentage",
    policy_id: "test-commission",
    book: "market",
    rate_bps: rateBps,
    provenance: nonProduction("test-fixture"),
  };
}

function fee(fixedMinor: number | null, variableBps: number | null): FeePolicy {
  return {
    kind: "fee",
    policy_id: "test-fee",
    book: "market",
    fixed_minor: fixedMinor,
    variable_bps: variableBps,
    provenance: nonProduction("test-fixture"),
  };
}

describe("shipped finance policies", () => {
  it("ships only non_production values and invents no rate or price", () => {
    expect(SHIPPED_POLICY_TEMPLATES.length).toBeGreaterThan(0);
    for (const policy of SHIPPED_POLICY_TEMPLATES) {
      expect(policy.provenance.status).toBe("non_production");
      expect(policy.provenance.approved_by).toBeNull();
      expect(policy.provenance.approval_reference).toBeNull();
      expect(policy.provenance.approved_at).toBeNull();
      expect(policy.provenance.source.trim()).not.toBe("");
    }
    expect(numbersIn(SHIPPED_POLICY_TEMPLATES)).toEqual([]);
  });

  it("refuses every shipped template in production as unapproved", () => {
    const engine = new FinancePolicyEngine("production");
    for (const policy of SHIPPED_POLICY_TEMPLATES) {
      expect(reasonOf(() => compute(engine, policy)), policy.policy_id).toBe(
        "unapproved_in_production",
      );
    }
  });

  it("refuses every shipped template in sandbox because its value is unknown", () => {
    const engine = new FinancePolicyEngine("sandbox");
    for (const policy of SHIPPED_POLICY_TEMPLATES) {
      expect(reasonOf(() => compute(engine, policy)), policy.policy_id).toBe("missing_rate");
    }
  });
});

describe("production refuses what is not approved", () => {
  it("refuses a non_production policy even when it carries a value", () => {
    const engine = new FinancePolicyEngine("production");
    expect(reasonOf(() => engine.commission(percentage(250), 10_000))).toBe(
      "unapproved_in_production",
    );
  });

  it("refuses a claimed approval with no approver", () => {
    const engine = new FinancePolicyEngine("production");
    const policy: CommissionPercentagePolicy = {
      ...percentage(250),
      provenance: approvedProvenance({
        source: "owner-decision",
        approved_by: "   ",
        approval_reference: "D-1",
        approved_at: HOUR,
      }),
    };
    expect(reasonOf(() => engine.commission(policy, 10_000))).toBe("incomplete_approval");
  });

  it("refuses a claimed approval with no reference or no valid timestamp", () => {
    const engine = new FinancePolicyEngine("production");
    const noReference: CommissionPercentagePolicy = {
      ...percentage(250),
      provenance: approvedProvenance({
        source: "owner-decision",
        approved_by: "owner",
        approval_reference: "",
        approved_at: HOUR,
      }),
    };
    expect(reasonOf(() => engine.commission(noReference, 10_000))).toBe("incomplete_approval");
    const badTimestamp: CommissionPercentagePolicy = {
      ...percentage(250),
      provenance: approvedProvenance({
        source: "owner-decision",
        approved_by: "owner",
        approval_reference: "D-1",
        approved_at: "not-a-date",
      }),
    };
    expect(reasonOf(() => engine.commission(badTimestamp, 10_000))).toBe("incomplete_approval");
  });

  it("refuses an approved policy whose required value is still unknown", () => {
    const engine = new FinancePolicyEngine("production");
    const policy: CommissionPercentagePolicy = {
      ...percentage(null),
      provenance: approvedProvenance({
        source: "owner-decision",
        approved_by: "owner",
        approval_reference: "D-1",
        approved_at: HOUR,
      }),
    };
    expect(reasonOf(() => engine.commission(policy, 10_000))).toBe("missing_rate");
  });
});

describe("computation with honest values", () => {
  const approved = () =>
    approvedProvenance({
      source: "owner-decision",
      approved_by: "owner",
      approval_reference: "D-1",
      approved_at: HOUR,
    });

  it("computes in production only under a complete approval record", () => {
    const engine = new FinancePolicyEngine("production");
    const policy: CommissionPercentagePolicy = { ...percentage(250), provenance: approved() };
    const result = engine.commission(policy, 10_000);
    expect(result.amount_minor).toBe(250);
    expect(result.policy_id).toBe("test-commission");
    expect(result.book).toBe("market");
    expect(result.mode).toBe("production");
    expect(result.provenance.status).toBe("approved");
  });

  it("computes every policy kind when its values are known", () => {
    const engine = new FinancePolicyEngine("sandbox");
    const fixed: CommissionPolicy = {
      kind: "commission_fixed",
      policy_id: "fixed",
      book: "market",
      fixed_minor: 400,
      provenance: nonProduction("test-fixture"),
    };
    expect(engine.commission(fixed, 10_000).amount_minor).toBe(400);

    const combined: CommissionPolicy = {
      kind: "commission_combined",
      policy_id: "combined",
      book: "market",
      rate_bps: 250,
      fixed_minor: 7,
      provenance: nonProduction("test-fixture"),
    };
    // 100 * 2.5% = 2.5, rounded half-even to 2; plus 7.
    expect(engine.commission(combined, 100).amount_minor).toBe(9);

    const discount: AnyFinancePolicy = {
      kind: "discount_fixed",
      policy_id: "discount",
      book: "market",
      fixed_minor: 300,
      provenance: nonProduction("test-fixture"),
    };
    expect(engine.discount(discount, 10_000).amount_minor).toBe(300);

    const tax: TaxPolicy = {
      kind: "tax",
      policy_id: "tax",
      book: "market",
      country_code: "SA",
      rate_bps: 1500,
      provenance: nonProduction("test-fixture"),
    };
    expect(engine.tax(tax, 10_000).amount_minor).toBe(1_500);

    const plan: PlanPolicy = {
      kind: "plan",
      policy_id: "plan",
      book: "move_pro",
      plan_id: "monthly",
      interval: "month",
      price_minor: 4_900,
      currency: "SAR",
      provenance: nonProduction("test-fixture"),
    };
    expect(engine.planPrice(plan).amount_minor).toBe(4_900);
    expect(engine.planPrice(plan).book).toBe("move_pro");
  });

  it("labels a sandbox result with the non_production provenance it used", () => {
    const engine = new FinancePolicyEngine("sandbox");
    const result = engine.commission(percentage(250), 10_000);
    expect(result.amount_minor).toBe(250);
    expect(result.mode).toBe("sandbox");
    expect(result.provenance.status).toBe("non_production");
  });

  it("treats a real zero as a value, not as unknown", () => {
    const engine = new FinancePolicyEngine("sandbox");
    expect(engine.commission(percentage(0), 10_000).amount_minor).toBe(0);
    expect(engine.fee(fee(0, 0), 10_000).amount_minor).toBe(0);
  });

  it("rounds basis points half-even", () => {
    const engine = new FinancePolicyEngine("sandbox");
    // 50% of 5, 15, 25 and 35 minor units: 2.5, 7.5, 12.5, 17.5.
    expect(engine.commission(percentage(5_000), 5).amount_minor).toBe(2);
    expect(engine.commission(percentage(5_000), 15).amount_minor).toBe(8);
    expect(engine.commission(percentage(5_000), 25).amount_minor).toBe(12);
    expect(engine.commission(percentage(5_000), 35).amount_minor).toBe(18);
  });

  it("applies a tier band's rate to the whole base, inclusive at the bound", () => {
    const engine = new FinancePolicyEngine("sandbox");
    const tiered: CommissionTieredPolicy = {
      kind: "commission_tiered",
      policy_id: "tiered",
      book: "trust",
      tiers: [
        { up_to_minor: 1_000, rate_bps: 1_000 },
        { up_to_minor: null, rate_bps: 2_000 },
      ],
      provenance: nonProduction("test-fixture"),
    };
    expect(engine.commission(tiered, 500).amount_minor).toBe(50);
    expect(engine.commission(tiered, 1_000).amount_minor).toBe(100);
    expect(engine.commission(tiered, 1_001).amount_minor).toBe(200);
  });
});

describe("refusals that protect the ledger from invented numbers", () => {
  const engine = new FinancePolicyEngine("sandbox");

  it("refuses an unknown policy kind", () => {
    const bogus = {
      kind: "commission_mystery",
      policy_id: "bogus",
      book: "market",
      provenance: nonProduction("test-fixture"),
    } as unknown as CommissionPolicy;
    expect(reasonOf(() => engine.commission(bogus, 100))).toBe("unknown_policy_kind");
  });

  it("refuses an unknown book", () => {
    const bogus = {
      ...percentage(250),
      book: "nowhere",
    } as unknown as CommissionPercentagePolicy;
    expect(reasonOf(() => engine.commission(bogus, 100))).toBe("unknown_book");
  });

  it("refuses an unknown provenance status or an empty source", () => {
    const badStatus = {
      ...percentage(250),
      provenance: { ...nonProduction("test-fixture"), status: "live" },
    } as unknown as CommissionPercentagePolicy;
    expect(reasonOf(() => engine.commission(badStatus, 100))).toBe("invalid_provenance");

    const noSource = {
      ...percentage(250),
      provenance: { ...nonProduction("test-fixture"), source: "  " },
    } as unknown as CommissionPercentagePolicy;
    expect(reasonOf(() => engine.commission(noSource, 100))).toBe("invalid_provenance");
  });

  it("refuses invalid base amounts", () => {
    expect(reasonOf(() => engine.commission(percentage(250), -1))).toBe("invalid_amount");
    expect(reasonOf(() => engine.commission(percentage(250), 1.5))).toBe("invalid_amount");
    expect(reasonOf(() => engine.commission(percentage(250), Number.MAX_SAFE_INTEGER + 2))).toBe(
      "invalid_amount",
    );
  });

  it("refuses an invalid rate rather than coercing it", () => {
    expect(reasonOf(() => engine.commission(percentage(-5), 100))).toBe("invalid_rate");
    expect(reasonOf(() => engine.commission(percentage(1.5), 100))).toBe("invalid_rate");
  });

  it("refuses malformed tiering", () => {
    const base = { kind: "commission_tiered", policy_id: "tiered", book: "trust" } as const;
    const provenance = nonProduction("test-fixture");

    const decreasing: CommissionTieredPolicy = {
      ...base,
      tiers: [
        { up_to_minor: 100, rate_bps: 100 },
        { up_to_minor: 50, rate_bps: 200 },
      ],
      provenance,
    };
    expect(reasonOf(() => engine.commission(decreasing, 100))).toBe("invalid_tiering");

    const openNotLast: CommissionTieredPolicy = {
      ...base,
      tiers: [
        { up_to_minor: null, rate_bps: 100 },
        { up_to_minor: 100, rate_bps: 200 },
      ],
      provenance,
    };
    expect(reasonOf(() => engine.commission(openNotLast, 100))).toBe("invalid_tiering");

    const empty: CommissionTieredPolicy = { ...base, tiers: [], provenance };
    expect(reasonOf(() => engine.commission(empty, 100))).toBe("invalid_tiering");

    const uncovered: CommissionTieredPolicy = {
      ...base,
      tiers: [{ up_to_minor: 100, rate_bps: 100 }],
      provenance,
    };
    expect(reasonOf(() => engine.commission(uncovered, 101))).toBe("invalid_tiering");
  });
});
