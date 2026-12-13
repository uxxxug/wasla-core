/**
 * Finance policies as configuration, with provenance (ADR 0029 §6).
 *
 * ADR 0029 keeps one ledger *engine* in CORE but moves the money to the product
 * whose book it is. The rates that engine applies — commission, fees,
 * discounts, tax, plan prices — are not code and they are not CORE's to invent.
 * They are configuration, and every value this repository ships is marked
 * `non_production` until an owner approval record exists.
 *
 * Two rules shape this file:
 *
 * 1. **No rate is invented.** A rate that is not known is `null`, never `0` and
 *    never a plausible-looking default. `null` means "unknown", and the engine
 *    refuses to compute with it rather than guessing. A genuine zero is written
 *    as `0` and is computable; the difference is deliberate and tested.
 * 2. **Approval is a record, not a flag.** A policy may claim to be `approved`
 *    only with an approver, an approval reference and an approval timestamp.
 *    The engine treats an incomplete claim as unapproved and refuses it in
 *    production.
 *
 * Rates are integer basis points (1 bp = 0.01%), never floating point, and
 * amounts are integer minor units. Rounding is half-even and lives in the
 * engine. Nothing here is on an HTTP surface; ADR 0029's finance slice is
 * internal until the contract governance issue (X3) is resolved.
 */

/** Where a computation is running. The engine takes this explicitly. */
export type DeploymentMode = "production" | "sandbox";

/**
 * Whether a policy may be used to move real money.
 *
 * `non_production` is the only status this repository may ship. `approved`
 * requires a complete `PolicyProvenance` and is the only status the engine
 * accepts in production mode.
 */
export type PolicyStatus = "non_production" | "approved";

/**
 * The three books ADR 0029 names. A fourth book is added by migration, never by
 * a request, which is why this is a closed union here rather than a free string.
 */
export type FinanceBook = "market" | "move_pro" | "trust";

/**
 * Where a policy value came from and whether it is approved.
 *
 * `source` is a short, specific statement of origin (for example
 * `shipped-template` or a decision-record reference). It is required for every
 * policy — an unattributed rate is exactly what an auditor cannot accept.
 */
export interface PolicyProvenance {
  readonly status: PolicyStatus;
  readonly source: string;
  readonly approved_by: string | null;
  readonly approval_reference: string | null;
  readonly approved_at: string | null;
  readonly note?: string;
}

/** Why the engine refused. Tests assert these, so they are stable names. */
export type PolicyRefusal =
  | "unknown_policy_kind"
  | "unknown_book"
  | "invalid_provenance"
  | "unapproved_in_production"
  | "incomplete_approval"
  | "missing_rate"
  | "invalid_amount"
  | "amount_out_of_range"
  | "invalid_rate"
  | "invalid_tiering"
  | "discount_exceeds_base";

/** A refusal is an ordinary `Error` with a stable reason and the policy named. */
export class PolicyError extends Error {
  constructor(
    readonly reason: PolicyRefusal,
    message: string,
  ) {
    super(message);
    this.name = "PolicyError";
  }
}

/** The provenance every value shipped in this repository carries. */
export function nonProduction(source: string, note?: string): PolicyProvenance {
  return {
    status: "non_production",
    source,
    approved_by: null,
    approval_reference: null,
    approved_at: null,
    ...(note === undefined ? {} : { note }),
  };
}

/**
 * The only way to describe an approved policy.
 *
 * It does not validate on construction — the engine does, so a malformed
 * approval is refused at the point of use with a reason, rather than throwing
 * while a module is being wired. Callers must supply all three fields; passing
 * an empty string is a malformed approval, not an approval.
 */
export function approvedProvenance(input: {
  source: string;
  approved_by: string;
  approval_reference: string;
  approved_at: string;
  note?: string;
}): PolicyProvenance {
  return {
    status: "approved",
    source: input.source,
    approved_by: input.approved_by,
    approval_reference: input.approval_reference,
    approved_at: input.approved_at,
    ...(input.note === undefined ? {} : { note: input.note }),
  };
}

export interface CommissionTier {
  /** Upper bound of the band, inclusive. `null` marks the final, open band. */
  readonly up_to_minor: number | null;
  readonly rate_bps: number | null;
}

interface PolicyBase {
  readonly policy_id: string;
  readonly book: FinanceBook;
  readonly provenance: PolicyProvenance;
}

export interface CommissionPercentagePolicy extends PolicyBase {
  readonly kind: "commission_percentage";
  readonly rate_bps: number | null;
}

export interface CommissionFixedPolicy extends PolicyBase {
  readonly kind: "commission_fixed";
  readonly fixed_minor: number | null;
}

export interface CommissionTieredPolicy extends PolicyBase {
  readonly kind: "commission_tiered";
  /** `null` means the tiering itself is unknown, not "no tiers". */
  readonly tiers: readonly CommissionTier[] | null;
}

export interface CommissionCombinedPolicy extends PolicyBase {
  readonly kind: "commission_combined";
  readonly rate_bps: number | null;
  readonly fixed_minor: number | null;
}

export interface FeePolicy extends PolicyBase {
  readonly kind: "fee";
  readonly fixed_minor: number | null;
  readonly variable_bps: number | null;
}

export interface DiscountPercentagePolicy extends PolicyBase {
  readonly kind: "discount_percentage";
  readonly rate_bps: number | null;
}

export interface DiscountFixedPolicy extends PolicyBase {
  readonly kind: "discount_fixed";
  readonly fixed_minor: number | null;
}

export interface TaxPolicy extends PolicyBase {
  readonly kind: "tax";
  readonly country_code: string;
  readonly rate_bps: number | null;
}

export type PlanInterval = "month" | "year";

export interface PlanPolicy extends PolicyBase {
  readonly kind: "plan";
  readonly plan_id: string;
  readonly interval: PlanInterval;
  readonly price_minor: number | null;
  readonly currency: string;
}

export type CommissionPolicy =
  | CommissionPercentagePolicy
  | CommissionFixedPolicy
  | CommissionTieredPolicy
  | CommissionCombinedPolicy;

export type DiscountPolicy = DiscountPercentagePolicy | DiscountFixedPolicy;

export type AnyFinancePolicy =
  | CommissionPolicy
  | FeePolicy
  | DiscountPolicy
  | TaxPolicy
  | PlanPolicy;

/**
 * Templates this repository ships.
 *
 * Every value is unknown (`null`) and every provenance is `non_production`:
 * these record the *shape* of the policies CORE will apply, never a rate. The
 * owner decides the actual commission rates, plan prices, fees and tax
 * registrations (ADR 0029, "Not decided here"). A template with a number in it
 * would be an invented production value, which is the one thing §6 forbids.
 */
export const SHIPPED_POLICY_TEMPLATES: readonly AnyFinancePolicy[] = [
  {
    kind: "commission_percentage",
    policy_id: "template-market-commission",
    book: "market",
    rate_bps: null,
    provenance: nonProduction("shipped-template", "commission rate awaits an owner decision"),
  },
  {
    kind: "commission_fixed",
    policy_id: "template-move-pro-commission",
    book: "move_pro",
    fixed_minor: null,
    provenance: nonProduction("shipped-template", "commission amount awaits an owner decision"),
  },
  {
    kind: "commission_tiered",
    policy_id: "template-trust-commission",
    book: "trust",
    tiers: null,
    provenance: nonProduction("shipped-template", "tiering awaits an owner decision"),
  },
  {
    kind: "fee",
    policy_id: "template-fee",
    book: "market",
    fixed_minor: null,
    variable_bps: null,
    provenance: nonProduction("shipped-template", "fees await an owner decision"),
  },
  {
    kind: "discount_percentage",
    policy_id: "template-discount",
    book: "market",
    rate_bps: null,
    provenance: nonProduction("shipped-template", "discount awaits an owner decision"),
  },
  {
    kind: "tax",
    policy_id: "template-tax-sa",
    book: "market",
    country_code: "SA",
    rate_bps: null,
    provenance: nonProduction("shipped-template", "tax registration awaits an owner decision"),
  },
  {
    kind: "plan",
    policy_id: "template-plan",
    book: "move_pro",
    plan_id: "template-plan",
    interval: "month",
    price_minor: null,
    currency: "SAR",
    provenance: nonProduction("shipped-template", "plan price awaits an owner decision"),
  },
];

/** The books ADR 0029 names, as a runtime set for validation. */
export const FINANCE_BOOKS: readonly FinanceBook[] = ["market", "move_pro", "trust"];
