/**
 * The finance policy engine (ADR 0029 §6).
 *
 * It turns a policy and a base amount into an amount of money to charge, credit
 * or tax — or refuses, with a reason, when the policy cannot honestly produce
 * one. The refusals are the point of this module as much as the arithmetic:
 *
 * - In **production** it refuses any policy whose provenance is not `approved`,
 *   and any claim of approval that lacks an approver, a reference or a valid
 *   timestamp. A policy cannot be activated by shipping it; only an owner
 *   approval record can.
 * - In **either** mode it refuses a policy with a `null` value. `null` means
 *   unknown, and CORE does not invent a rate. A real `0` is a value and is
 *   computed normally.
 *
 * Rates are integer basis points and amounts integer minor units, so no
 * floating-point value ever enters a money decision. Basis-point products are
 * rounded half-even, explicitly, because "round however JavaScript does" is a
 * policy nobody signed.
 *
 * Tiered commission is banded: the tier whose inclusive upper bound contains
 * the base sets the rate applied to the whole base. That interpretation is
 * documented here and in `docs/finance-policies.md`; every shipped tiered
 * template is empty, so no owner rate depends on it yet.
 */
import {
  FINANCE_BOOKS,
  PolicyError,
  type AnyFinancePolicy,
  type CommissionPolicy,
  type CommissionTier,
  type DeploymentMode,
  type DiscountPolicy,
  type FeePolicy,
  type FinanceBook,
  type PlanPolicy,
  type PolicyProvenance,
  type TaxPolicy,
} from "./policy.js";

/** The outcome of an honest computation, carrying the provenance that allowed it. */
export interface PolicyResult {
  readonly amount_minor: number;
  readonly policy_id: string;
  readonly book: FinanceBook;
  readonly provenance: PolicyProvenance;
  readonly mode: DeploymentMode;
}

const BPS_PER_UNIT = 10_000n;
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The one door from exact `BigInt` arithmetic back to a `number`.
 *
 * `Number(big)` silently rounds anything above 2^53 - 1 to the nearest double,
 * so a result that is too large would leave this engine as a *different*
 * amount of money with no error. Every computed amount passes through here
 * and is refused as `amount_out_of_range` instead. Negative results cannot
 * arise from validated inputs, but the check is symmetric so the invariant is
 * stated rather than inferred.
 */
function toSafeMinor(value: bigint, policyId: string, what: string): number {
  if (value > MAX_SAFE_MINOR || value < -MAX_SAFE_MINOR) {
    throw new PolicyError(
      "amount_out_of_range",
      `policy ${policyId} would compute ${what} of ${value.toString()} minor units, outside the exactly representable range (|x| <= ${Number.MAX_SAFE_INTEGER})`,
    );
  }
  const result = Number(value);
  // Normalise -0 so a zero amount is always the same value.
  return result === 0 ? 0 : result;
}

/**
 * `base * rate_bps / 10_000`, rounded to the nearest minor unit, half-even.
 *
 * Integer-only: `BigInt` keeps the product exact, and the tie test compares the
 * remainder with the denominator rather than trusting binary floating point.
 * Returns a `bigint` so callers can add parts exactly before converting once.
 */
function applyRateBps(baseMinor: number, rateBps: number): bigint {
  const numerator = BigInt(baseMinor) * BigInt(rateBps);
  const quotient = numerator / BPS_PER_UNIT;
  const remainder = numerator % BPS_PER_UNIT;
  const doubled = remainder * 2n;
  if (doubled > BPS_PER_UNIT || (doubled === BPS_PER_UNIT && quotient % 2n !== 0n)) {
    return quotient + 1n;
  }
  return quotient;
}

/**
 * Adds already-computed minor-unit amounts exactly, refusing a total that is
 * not exactly representable as a `number`.
 *
 * This is how a caller combines a fee, a tax and a commission into one charge:
 * `a + b + c` on `number` loses precision silently past 2^53 - 1, which is the
 * defect this function exists to make impossible. Each part must itself be a
 * safe integer (any sign: a discount may be passed negated).
 */
export function sumMinor(parts: readonly number[], label = "sum"): number {
  let total = 0n;
  for (const part of parts) {
    if (typeof part !== "number" || !Number.isSafeInteger(part)) {
      throw new PolicyError(
        "invalid_amount",
        `${label} was given a part that is not a safe integer number of minor units (${String(part)})`,
      );
    }
    total += BigInt(part);
  }
  return toSafeMinor(total, label, "a total");
}

const BOOK_SET: ReadonlySet<string> = new Set<string>(FINANCE_BOOKS);

function isFinanceBook(value: string): value is FinanceBook {
  return BOOK_SET.has(value);
}

function isTimestamp(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "" && !Number.isNaN(Date.parse(value));
}

/**
 * A required policy number: present and well-formed, or refused.
 *
 * `field` names the value so the refusal says which one is missing, which is
 * what an owner needs to fill it in.
 */
function requireValue(value: number | null, policyId: string, field: string): number {
  if (value === null) {
    throw new PolicyError(
      "missing_rate",
      `policy ${policyId} has no ${field}; CORE does not invent rates or prices`,
    );
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PolicyError(
      "invalid_amount",
      `policy ${policyId} has an invalid ${field} (${String(value)}); expected a non-negative integer`,
    );
  }
  return value === 0 ? 0 : value;
}

function requireRate(value: number | null, policyId: string, field: string): number {
  if (value === null) {
    throw new PolicyError(
      "missing_rate",
      `policy ${policyId} has no ${field}; CORE does not invent rates`,
    );
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new PolicyError(
      "invalid_rate",
      `policy ${policyId} has an invalid ${field} (${String(value)}); expected non-negative basis points`,
    );
  }
  return value === 0 ? 0 : value;
}

function assertBase(baseMinor: number, policyId: string): void {
  if (typeof baseMinor !== "number" || !Number.isSafeInteger(baseMinor) || baseMinor < 0) {
    throw new PolicyError(
      "invalid_amount",
      `policy ${policyId} was asked to compute on an invalid base amount (${String(baseMinor)})`,
    );
  }
}

/**
 * Checks a policy's book and provenance, and — in production — that it is
 * approved. Returns nothing: the caller already holds the policy.
 *
 * Exported for the books' charge engine (`src/modules/books/charges.ts`), so a
 * charge schedule is held to exactly the provenance rules a single policy is.
 */
export function assertUsable(
  policy: { policy_id: string; book: FinanceBook; provenance: PolicyProvenance },
  mode: DeploymentMode,
): void {
  const id = policy.policy_id;
  if (!isFinanceBook(policy.book)) {
    throw new PolicyError("unknown_book", `policy ${id} names an unknown book (${String(policy.book)})`);
  }
  const provenance = policy.provenance;
  if (provenance === null || typeof provenance !== "object") {
    throw new PolicyError("invalid_provenance", `policy ${id} has no provenance`);
  }
  if (provenance.status !== "non_production" && provenance.status !== "approved") {
    throw new PolicyError(
      "invalid_provenance",
      `policy ${id} has an unknown provenance status (${String(provenance.status)})`,
    );
  }
  if (typeof provenance.source !== "string" || provenance.source.trim() === "") {
    throw new PolicyError("invalid_provenance", `policy ${id} has no provenance source`);
  }
  if (provenance.status === "approved") {
    const complete =
      typeof provenance.approved_by === "string" &&
      provenance.approved_by.trim() !== "" &&
      typeof provenance.approval_reference === "string" &&
      provenance.approval_reference.trim() !== "" &&
      isTimestamp(provenance.approved_at);
    if (!complete) {
      throw new PolicyError(
        "incomplete_approval",
        `policy ${id} claims approval without a complete approver, reference and timestamp`,
      );
    }
  }
  if (mode === "production" && provenance.status !== "approved") {
    throw new PolicyError(
      "unapproved_in_production",
      `policy ${id} is ${provenance.status} and cannot be used in production without an owner approval record`,
    );
  }
}

function resolveTierRate(tiers: readonly CommissionTier[] | null, baseMinor: number, policyId: string): number {
  if (tiers === null) {
    throw new PolicyError(
      "missing_rate",
      `policy ${policyId} has no tiering; CORE does not invent rates`,
    );
  }
  if (tiers.length === 0) {
    throw new PolicyError("invalid_tiering", `policy ${policyId} declares no tiers`);
  }

  let previousBound = -1;
  let openBands = 0;
  for (let index = 0; index < tiers.length; index += 1) {
    const tier = tiers[index]!;
    if (tier.up_to_minor === null) {
      openBands += 1;
      if (index !== tiers.length - 1) {
        throw new PolicyError(
          "invalid_tiering",
          `policy ${policyId} has an open tier before its last tier`,
        );
      }
    } else {
      if (typeof tier.up_to_minor !== "number" || !Number.isSafeInteger(tier.up_to_minor) || tier.up_to_minor < 0) {
        throw new PolicyError(
          "invalid_tiering",
          `policy ${policyId} has an invalid tier bound (${String(tier.up_to_minor)})`,
        );
      }
      if (tier.up_to_minor <= previousBound) {
        throw new PolicyError(
          "invalid_tiering",
          `policy ${policyId} has tier bounds that do not strictly increase`,
        );
      }
      previousBound = tier.up_to_minor;
    }
  }
  if (openBands > 1) {
    throw new PolicyError("invalid_tiering", `policy ${policyId} has more than one open tier`);
  }

  const band = tiers.find((tier) => tier.up_to_minor === null || baseMinor <= tier.up_to_minor);
  if (band === undefined) {
    throw new PolicyError(
      "invalid_tiering",
      `policy ${policyId} has no tier that covers the base amount ${baseMinor}`,
    );
  }
  return requireRate(band.rate_bps, policyId, "tier rate_bps");
}

/** The engine. One instance per deployment mode. */
export class FinancePolicyEngine {
  constructor(readonly mode: DeploymentMode) {}

  /** Commission for a base amount: percentage, fixed, tiered or combined. */
  commission(policy: CommissionPolicy, baseMinor: number): PolicyResult {
    const id = (policy as { policy_id?: string }).policy_id ?? "unknown";
    assertUsable(policy, this.mode);
    assertBase(baseMinor, id);
    let amount: bigint;
    switch (policy.kind) {
      case "commission_percentage":
        amount = applyRateBps(baseMinor, requireRate(policy.rate_bps, id, "commission rate_bps"));
        break;
      case "commission_fixed":
        amount = BigInt(requireValue(policy.fixed_minor, id, "commission fixed_minor"));
        break;
      case "commission_combined":
        amount =
          applyRateBps(baseMinor, requireRate(policy.rate_bps, id, "commission rate_bps")) +
          BigInt(requireValue(policy.fixed_minor, id, "commission fixed_minor"));
        break;
      case "commission_tiered":
        amount = applyRateBps(baseMinor, resolveTierRate(policy.tiers, baseMinor, id));
        break;
      default:
        throw new PolicyError(
          "unknown_policy_kind",
          `policy ${id} has an unknown commission kind (${String((policy as { kind?: string }).kind)})`,
        );
    }
    return this.result(policy, toSafeMinor(amount, id, "a commission"));
  }

  /** A fixed plus variable fee. */
  fee(policy: FeePolicy, baseMinor: number): PolicyResult {
    const id = policy.policy_id;
    assertUsable(policy, this.mode);
    assertBase(baseMinor, id);
    if (policy.kind !== "fee") {
      throw new PolicyError("unknown_policy_kind", `policy ${id} is not a fee policy`);
    }
    const amount =
      BigInt(requireValue(policy.fixed_minor, id, "fee fixed_minor")) +
      applyRateBps(baseMinor, requireRate(policy.variable_bps, id, "fee variable_bps"));
    return this.result(policy, toSafeMinor(amount, id, "a fee"));
  }

  /** A discount: a percentage of the base or a fixed amount off it. */
  discount(policy: DiscountPolicy, baseMinor: number): PolicyResult {
    const id = (policy as { policy_id?: string }).policy_id ?? "unknown";
    assertUsable(policy, this.mode);
    assertBase(baseMinor, id);
    let amount: bigint;
    switch (policy.kind) {
      case "discount_percentage":
        amount = applyRateBps(baseMinor, requireRate(policy.rate_bps, id, "discount rate_bps"));
        break;
      case "discount_fixed":
        amount = BigInt(requireValue(policy.fixed_minor, id, "discount fixed_minor"));
        break;
      default:
        throw new PolicyError(
          "unknown_policy_kind",
          `policy ${id} has an unknown discount kind (${String((policy as { kind?: string }).kind)})`,
        );
    }
    // A discount takes money off the base; it cannot take off more than the
    // base holds. A fixed discount above the base, or a percentage above
    // 100%, would make `base - discount` negative — a charge that pays the
    // payer. Refused rather than capped: capping is a commercial rule
    // (ADR 0029 §6) and CORE does not invent one.
    if (amount > BigInt(baseMinor)) {
      throw new PolicyError(
        "discount_exceeds_base",
        `policy ${id} would discount ${amount.toString()} minor units from a base of ${baseMinor}; a discount cannot exceed its base`,
      );
    }
    return this.result(policy, toSafeMinor(amount, id, "a discount"));
  }

  /** Tax for a country, as a percentage of the base. */
  tax(policy: TaxPolicy, baseMinor: number): PolicyResult {
    const id = policy.policy_id;
    assertUsable(policy, this.mode);
    assertBase(baseMinor, id);
    if (policy.kind !== "tax") {
      throw new PolicyError("unknown_policy_kind", `policy ${id} is not a tax policy`);
    }
    if (typeof policy.country_code !== "string" || policy.country_code.trim() === "") {
      throw new PolicyError("invalid_provenance", `policy ${id} does not name a country`);
    }
    const amount = applyRateBps(baseMinor, requireRate(policy.rate_bps, id, "tax rate_bps"));
    return this.result(policy, toSafeMinor(amount, id, "a tax"));
  }

  /** A plan's price. No base amount: the price is the whole number. */
  planPrice(policy: PlanPolicy): PolicyResult {
    const id = policy.policy_id;
    assertUsable(policy, this.mode);
    if (policy.kind !== "plan") {
      throw new PolicyError("unknown_policy_kind", `policy ${id} is not a plan policy`);
    }
    const amount = requireValue(policy.price_minor, id, "plan price_minor");
    return this.result(policy, amount);
  }

  private result(policy: AnyFinancePolicy, amountMinor: number): PolicyResult {
    return {
      amount_minor: amountMinor,
      policy_id: policy.policy_id,
      book: policy.book,
      provenance: policy.provenance,
      mode: this.mode,
    };
  }
}
