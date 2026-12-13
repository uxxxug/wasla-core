/**
 * The charge engine (ADR 0029 §4, §6): one configurable schedule turns a base
 * price into every amount a sale moves — discounts, fixed + variable fees on
 * either side, tax (exclusive or inclusive), commission, tax on the platform's
 * own charges — and proves the pieces add up before anything is posted.
 *
 * What it is not: a price list. A schedule is configuration with provenance
 * (`PolicyProvenance`, the same record the policy layer uses), every value is
 * `bigint` minor units or basis points, and **no rate in this repository is a
 * production value**. A value nobody has decided is `null` and is refused
 * (`missing_rate`); a genuine zero is `0n` and computes. In `production` mode a
 * schedule without a complete owner approval record is refused before any
 * arithmetic (`unapproved_in_production`).
 *
 * The computation, in one fixed order (the order is the rule, so it is not
 * configurable by accident):
 *
 *   1. Discounts, in the order listed, each on what remains of the base:
 *      `fixed + round(remaining × rate)`. One that would exceed what remains is
 *      refused, never capped (#125: a discount never exceeds its base).
 *      Payee-funded discounts lower the payee's revenue; platform-funded
 *      ones are paid by the platform and do not.
 *   2. Price `P = base − all discounts` — what the customer is charged for the goods.
 *   3. Customer fees on `P`: `fixed + round(P × rate)` each.
 *   4. Tax on `P + taxable customer fees`. Exclusive: `round(taxable × r / 10 000)`,
 *      added on top. Inclusive: `round(taxable × r / (10 000 + r))`, already inside `P`.
 *   5. Customer total `C = P + customer fees + exclusive tax`.
 *   6. Payee revenue ex-tax `R = base − payee-funded discounts − inclusive tax`.
 *   7. Commission and payee fees on `R`; tax on the taxable ones when the tax
 *      component says the platform's own charges are taxed.
 *   8. Payee net `N = R − commission − payee fees − tax on them`; a
 *      negative `N` is refused (`charges_exceed_revenue`).
 *
 * The identity the engine asserts on every result (and the tests prove for
 * every fixture): `C + platform discounts = N + commission + all fees + all tax`.
 * It is exactly the balance of the capture journal in `postings.ts`.
 */
import { assertUsable } from "../money/policy-engine.js";
import { FINANCE_BOOKS, PolicyError, type DeploymentMode, type FinanceBook, type PolicyProvenance } from "../money/policy.js";
import { isKnownCurrency } from "./currency.js";
import { BPS_PER_UNIT, divideRounded, isRoundingMode, type RoundingMode } from "./rounding.js";

const INT8_MAX = 2n ** 63n - 1n;

export type ChargeRefusalCode =
  | "invalid_schedule"
  | "unknown_book"
  | "unknown_currency"
  | "invalid_provenance"
  | "incomplete_approval"
  | "unapproved_in_production"
  | "missing_rate"
  | "invalid_rate"
  | "invalid_amount"
  | "amount_out_of_range"
  | "invalid_rounding"
  | "invalid_tiering"
  | "discount_exceeds_base"
  | "charges_exceed_revenue";

export class ChargeRefusal extends Error {
  constructor(
    readonly code: ChargeRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "ChargeRefusal";
  }
}

export type DiscountFunding = "payee" | "platform";

/** `null` is "not decided" and refused; `0n` is a decided zero. */
interface RatedComponent {
  readonly component_id: string;
  readonly fixed_minor: bigint | null;
  readonly rate_bps: bigint | null;
  readonly rounding: RoundingMode;
}

export interface DiscountComponent extends RatedComponent {
  readonly funded_by: DiscountFunding;
}

export interface FeeComponent extends RatedComponent {
  /** Whether the tax component applies to this fee. */
  readonly taxable: boolean;
}

export interface CommissionTier {
  /** Inclusive upper bound of the band; `null` is the final, open band. */
  readonly up_to_minor: bigint | null;
  readonly rate_bps: bigint | null;
}

export interface CommissionComponent extends RatedComponent {
  /**
   * Banded commission, as the policy layer reads it: the band containing the
   * payee revenue sets the rate for the whole of it. When present it
   * replaces `rate_bps` (which must then be `null`). `fixed_minor` still adds.
   */
  readonly tiers?: readonly CommissionTier[];
  readonly taxable: boolean;
}

export type TaxInclusion = "exclusive" | "inclusive";

export interface TaxComponent {
  readonly component_id: string;
  readonly country_code: string;
  readonly rate_bps: bigint | null;
  readonly inclusion: TaxInclusion;
  readonly rounding: RoundingMode;
  /** Whether taxable commission and payee fees are taxed too (exclusive, charged to the payee). */
  readonly applies_to_platform_charges: boolean;
}

export interface ChargeSchedule {
  readonly schedule_id: string;
  readonly book: FinanceBook;
  readonly currency: string;
  readonly provenance: PolicyProvenance;
  readonly discounts: readonly DiscountComponent[];
  readonly customer_fees: readonly FeeComponent[];
  readonly tax: TaxComponent | null;
  readonly commission: CommissionComponent | null;
  readonly payee_fees: readonly FeeComponent[];
}

export interface ComponentAmount {
  readonly component_id: string;
  /** The amount the rate was applied to. */
  readonly basis_minor: bigint;
  readonly amount_minor: bigint;
}

export interface DiscountAmount extends ComponentAmount {
  readonly funded_by: DiscountFunding;
}

export interface ChargeBreakdown {
  readonly schedule_id: string;
  readonly book: FinanceBook;
  readonly currency: string;
  readonly mode: DeploymentMode;
  readonly provenance: PolicyProvenance;
  readonly base_minor: bigint;
  readonly discounts: readonly DiscountAmount[];
  readonly payee_discount_minor: bigint;
  readonly platform_discount_minor: bigint;
  /** `base − all discounts`. */
  readonly price_minor: bigint;
  readonly customer_fees: readonly ComponentAmount[];
  readonly customer_fee_minor: bigint;
  readonly tax_component_id: string | null;
  readonly tax_inclusion: TaxInclusion | null;
  readonly customer_taxable_minor: bigint;
  readonly customer_tax_minor: bigint;
  /** What the customer pays. */
  readonly customer_total_minor: bigint;
  /** `base − payee-funded discounts − inclusive tax`. */
  readonly payee_revenue_minor: bigint;
  readonly commission: ComponentAmount | null;
  readonly commission_minor: bigint;
  readonly payee_fees: readonly ComponentAmount[];
  readonly payee_fee_minor: bigint;
  readonly platform_charge_tax_minor: bigint;
  /** What the payee (or provider) is owed. */
  readonly payee_net_minor: bigint;
  /** Inclusive tax carried inside taxable customer fees (0 unless tax is inclusive and fees are taxable). */
  readonly customer_fee_tax_inside_minor: bigint;
  /** Every fee, both sides, net of any inclusive tax inside them: the platform's fee revenue. */
  readonly fee_minor: bigint;
  /** Every tax, both sides. */
  readonly tax_minor: bigint;
}

function refuse(code: ChargeRefusalCode, message: string): never {
  throw new ChargeRefusal(code, message);
}

function assertMinor(value: unknown, what: string): asserts value is bigint {
  if (typeof value !== "bigint") refuse("invalid_amount", `${what} must be a bigint of minor units`);
  if (value < 0n) refuse("invalid_amount", `${what} must not be negative (${value})`);
  if (value > INT8_MAX) refuse("amount_out_of_range", `${what} (${value}) does not fit a bigint column`);
}

function decided(value: bigint | null, where: string, field: string, kind: "rate" | "amount"): bigint {
  if (value === null) refuse("missing_rate", `${where} has no ${field}; CORE does not invent rates or prices`);
  if (typeof value !== "bigint" || value < 0n) {
    refuse(kind === "rate" ? "invalid_rate" : "invalid_amount", `${where} has an invalid ${field} (${String(value)})`);
  }
  if (value > INT8_MAX) refuse("amount_out_of_range", `${where} ${field} does not fit a bigint column`);
  return value;
}

function rounding(mode: unknown, where: string): RoundingMode {
  if (!isRoundingMode(mode)) refuse("invalid_rounding", `${where} names no known rounding mode (${String(mode)})`);
  return mode;
}

function bounded(value: bigint, what: string): bigint {
  if (value > INT8_MAX || value < -INT8_MAX) refuse("amount_out_of_range", `${what} (${value}) does not fit a bigint column`);
  return value;
}

function ratedAmount(component: RatedComponent, basis: bigint, where: string, rateOverride?: bigint): bigint {
  const fixed = decided(component.fixed_minor, where, "fixed_minor", "amount");
  const rate = rateOverride ?? decided(component.rate_bps, where, "rate_bps", "rate");
  const mode = rounding(component.rounding, where);
  return bounded(fixed + divideRounded(basis * rate, BPS_PER_UNIT, mode), `${where} amount`);
}

function tierRate(component: CommissionComponent, basis: bigint, where: string): bigint {
  const tiers = component.tiers!;
  if (component.rate_bps !== null) refuse("invalid_tiering", `${where} declares both tiers and a flat rate_bps`);
  if (tiers.length === 0) refuse("invalid_tiering", `${where} declares no tiers`);
  let previous = -1n;
  for (const [index, tier] of tiers.entries()) {
    if (tier.up_to_minor === null) {
      if (index !== tiers.length - 1) refuse("invalid_tiering", `${where} has an open tier before its last`);
    } else {
      if (typeof tier.up_to_minor !== "bigint" || tier.up_to_minor < 0n || tier.up_to_minor <= previous) {
        refuse("invalid_tiering", `${where} has tier bounds that are not strictly increasing non-negative bigints`);
      }
      previous = tier.up_to_minor;
    }
  }
  const band = tiers.find((tier) => tier.up_to_minor === null || basis <= tier.up_to_minor);
  if (!band) refuse("invalid_tiering", `${where} has no tier covering ${basis}`);
  return decided(band.rate_bps, where, "tier rate_bps", "rate");
}

function assertSchedule(schedule: ChargeSchedule, mode: DeploymentMode): void {
  if (schedule === null || typeof schedule !== "object") refuse("invalid_schedule", "a charge schedule is required");
  if (typeof schedule.schedule_id !== "string" || schedule.schedule_id.trim() === "") {
    refuse("invalid_schedule", "a charge schedule needs a schedule_id");
  }
  if (!(FINANCE_BOOKS as readonly string[]).includes(schedule.book)) {
    refuse("unknown_book", `schedule ${schedule.schedule_id} names an unknown book (${String(schedule.book)})`);
  }
  if (!isKnownCurrency(schedule.currency)) {
    refuse("unknown_currency", `schedule ${schedule.schedule_id} is in ${String(schedule.currency)}, which has no recorded exponent`);
  }
  try {
    assertUsable({ policy_id: schedule.schedule_id, book: schedule.book, provenance: schedule.provenance }, mode);
  } catch (error) {
    if (error instanceof PolicyError) refuse(error.reason as ChargeRefusalCode, error.message);
    throw error;
  }
  const ids = new Set<string>();
  const all = [
    ...schedule.discounts,
    ...schedule.customer_fees,
    ...schedule.payee_fees,
    ...(schedule.commission ? [schedule.commission] : []),
    ...(schedule.tax ? [schedule.tax] : []),
  ];
  for (const component of all) {
    if (typeof component.component_id !== "string" || component.component_id.trim() === "") {
      refuse("invalid_schedule", `schedule ${schedule.schedule_id} has a component without an id`);
    }
    if (ids.has(component.component_id)) {
      refuse("invalid_schedule", `schedule ${schedule.schedule_id} repeats component ${component.component_id}`);
    }
    ids.add(component.component_id);
  }
  // Every value and rounding rule is judged before any arithmetic, so a
  // schedule is refused as a whole — never accepted for one base and refused
  // for another because a later stage happened not to be reached.
  const rated: [RatedComponent, string][] = [
    ...schedule.discounts.map((c): [RatedComponent, string] => [c, `discount ${c.component_id}`]),
    ...schedule.customer_fees.map((c): [RatedComponent, string] => [c, `customer fee ${c.component_id}`]),
    ...schedule.payee_fees.map((c): [RatedComponent, string] => [c, `payee fee ${c.component_id}`]),
    ...(schedule.commission ? [[schedule.commission, `commission ${schedule.commission.component_id}`] as [RatedComponent, string]] : []),
  ];
  for (const [component, where] of rated) {
    rounding(component.rounding, where);
    decided(component.fixed_minor, where, "fixed_minor", "amount");
    const tiered = component === schedule.commission && schedule.commission.tiers !== undefined;
    if (!tiered) decided(component.rate_bps, where, "rate_bps", "rate");
  }
  if (schedule.tax) {
    rounding(schedule.tax.rounding, `tax ${schedule.tax.component_id}`);
    decided(schedule.tax.rate_bps, `tax ${schedule.tax.component_id}`, "rate_bps", "rate");
  }
  for (const discount of schedule.discounts) {
    if (discount.funded_by !== "payee" && discount.funded_by !== "platform") {
      refuse("invalid_schedule", `discount ${discount.component_id} must be funded by payee or platform`);
    }
  }
  const tax = schedule.tax;
  if (tax) {
    if (tax.inclusion !== "exclusive" && tax.inclusion !== "inclusive") {
      refuse("invalid_schedule", `tax ${tax.component_id} is neither exclusive nor inclusive`);
    }
    if (typeof tax.country_code !== "string" || !/^[A-Z]{2}$/.test(tax.country_code)) {
      refuse("invalid_schedule", `tax ${tax.component_id} must name an ISO 3166 alpha-2 country`);
    }
  }
}

/**
 * Computes a sale. `mode` is explicit, as the policy engine's is: the same
 * schedule computes in `sandbox` and is refused in `production` until approved.
 */
export function computeCharge(schedule: ChargeSchedule, baseMinor: bigint, mode: DeploymentMode): ChargeBreakdown {
  if (mode !== "production" && mode !== "sandbox") refuse("invalid_schedule", `unknown deployment mode "${String(mode)}"`);
  assertSchedule(schedule, mode);
  assertMinor(baseMinor, "base_minor");

  // 1–2. Discounts, sequentially, each on what remains.
  let remaining = baseMinor;
  let payeeDiscount = 0n;
  let platformDiscount = 0n;
  const discounts: DiscountAmount[] = [];
  for (const discount of schedule.discounts) {
    const where = `discount ${discount.component_id}`;
    const amount = ratedAmount(discount, remaining, where);
    if (amount > remaining) {
      refuse("discount_exceeds_base", `${where} would take ${amount} from ${remaining}; a discount never exceeds its base`);
    }
    discounts.push({ component_id: discount.component_id, funded_by: discount.funded_by, basis_minor: remaining, amount_minor: amount });
    remaining -= amount;
    if (discount.funded_by === "payee") payeeDiscount += amount;
    else platformDiscount += amount;
  }
  const price = remaining;

  // 3. Customer fees on the price.
  const customerFees = schedule.customer_fees.map((fee) => ({
    component_id: fee.component_id,
    basis_minor: price,
    amount_minor: ratedAmount(fee, price, `customer fee ${fee.component_id}`),
  }));
  const customerFee = customerFees.reduce((sum, fee) => sum + fee.amount_minor, 0n);
  const taxableCustomerFees = schedule.customer_fees.reduce(
    (sum, fee, index) => (fee.taxable ? sum + customerFees[index]!.amount_minor : sum),
    0n,
  );

  // 4. Tax.
  const tax = schedule.tax;
  let taxRate = 0n;
  let customerTaxable = 0n;
  let customerTax = 0n;
  if (tax) {
    const where = `tax ${tax.component_id}`;
    taxRate = decided(tax.rate_bps, where, "rate_bps", "rate");
    const mode_ = rounding(tax.rounding, where);
    customerTaxable = price + taxableCustomerFees;
    customerTax =
      tax.inclusion === "exclusive"
        ? divideRounded(customerTaxable * taxRate, BPS_PER_UNIT, mode_)
        : divideRounded(customerTaxable * taxRate, BPS_PER_UNIT + taxRate, mode_);
  }
  const inclusiveTax = tax?.inclusion === "inclusive" ? customerTax : 0n;
  const exclusiveTax = tax?.inclusion === "exclusive" ? customerTax : 0n;

  // 5. Customer total.
  const customerTotal = bounded(price + customerFee + exclusiveTax, "customer total");

  // 6. Payee revenue ex-tax. Inclusive tax on a taxable customer fee is the
  // platform's to remit out of that fee, so only the tax on the price leaves
  // the payee's revenue.
  let taxInsidePrice = inclusiveTax;
  if (tax?.inclusion === "inclusive" && taxableCustomerFees > 0n && customerTaxable > 0n) {
    taxInsidePrice = divideRounded(inclusiveTax * price, customerTaxable, tax.rounding);
  }
  const revenue = baseMinor - payeeDiscount - taxInsidePrice;

  // 7. Commission, payee fees and the tax on them.
  let commission: ComponentAmount | null = null;
  if (schedule.commission) {
    const c = schedule.commission;
    const where = `commission ${c.component_id}`;
    const amount = c.tiers === undefined ? ratedAmount(c, revenue, where) : ratedAmount(c, revenue, where, tierRate(c, revenue, where));
    commission = { component_id: c.component_id, basis_minor: revenue, amount_minor: amount };
  }
  const commissionMinor = commission?.amount_minor ?? 0n;
  const payeeFees = schedule.payee_fees.map((fee) => ({
    component_id: fee.component_id,
    basis_minor: revenue,
    amount_minor: ratedAmount(fee, revenue, `payee fee ${fee.component_id}`),
  }));
  const payeeFee = payeeFees.reduce((sum, fee) => sum + fee.amount_minor, 0n);
  let platformChargeTax = 0n;
  if (tax?.applies_to_platform_charges) {
    const taxablePlatform =
      (schedule.commission?.taxable ? commissionMinor : 0n) +
      schedule.payee_fees.reduce((sum, fee, index) => (fee.taxable ? sum + payeeFees[index]!.amount_minor : sum), 0n);
    platformChargeTax = divideRounded(taxablePlatform * taxRate, BPS_PER_UNIT, tax.rounding);
  }

  // 8. Payee net.
  const net = revenue - commissionMinor - payeeFee - platformChargeTax;
  if (net < 0n) {
    refuse(
      "charges_exceed_revenue",
      `schedule ${schedule.schedule_id}: commission, fees and their tax (${commissionMinor + payeeFee + platformChargeTax}) exceed the payee revenue (${revenue})`,
    );
  }

  const breakdown: ChargeBreakdown = {
    schedule_id: schedule.schedule_id,
    book: schedule.book,
    currency: schedule.currency,
    mode,
    provenance: schedule.provenance,
    base_minor: baseMinor,
    discounts,
    payee_discount_minor: payeeDiscount,
    platform_discount_minor: platformDiscount,
    price_minor: price,
    customer_fees: customerFees,
    customer_fee_minor: customerFee,
    tax_component_id: tax?.component_id ?? null,
    tax_inclusion: tax?.inclusion ?? null,
    customer_taxable_minor: customerTaxable,
    customer_tax_minor: customerTax,
    customer_total_minor: customerTotal,
    payee_revenue_minor: revenue,
    commission,
    commission_minor: commissionMinor,
    payee_fees: payeeFees,
    payee_fee_minor: payeeFee,
    platform_charge_tax_minor: platformChargeTax,
    payee_net_minor: net,
    customer_fee_tax_inside_minor: inclusiveTax - taxInsidePrice,
    fee_minor: bounded(customerFee - (inclusiveTax - taxInsidePrice) + payeeFee, "fees"),
    tax_minor: bounded(customerTax + platformChargeTax, "tax"),
  };
  assertConserved(breakdown);
  return breakdown;
}

/**
 * `C + platform discounts = N + commission + fees + tax`, exactly. The engine
 * checks its own result: a breakdown that does not conserve money is a defect
 * in this file, and it must stop here rather than reach a journal.
 */
export function assertConserved(b: ChargeBreakdown): void {
  const inflow = b.customer_total_minor + b.platform_discount_minor;
  const outflow = b.payee_net_minor + b.commission_minor + b.fee_minor + b.tax_minor;
  if (inflow !== outflow) {
    throw new Error(`charge ${b.schedule_id} does not conserve money: in ${inflow}, out ${outflow}`);
  }
}

/**
 * Every shape a book's schedule can take, with nothing decided in it: every
 * value is `null` and the provenance is `non_production`. Computing with any
 * of these is refused (`missing_rate`) in every mode — they record structure,
 * not prices. The owner decides the values (ADR 0029 "Not decided here").
 */
export const SHIPPED_CHARGE_SCHEDULE_TEMPLATES: readonly ChargeSchedule[] = (["market", "move_pro", "trust"] as const).map(
  (book): ChargeSchedule => ({
    schedule_id: `template-${book}-sale`,
    book,
    currency: "SAR",
    provenance: {
      status: "non_production",
      source: "shipped-template",
      approved_by: null,
      approval_reference: null,
      approved_at: null,
      note: "every rate awaits an owner decision",
    },
    discounts: [],
    customer_fees: [],
    tax: {
      component_id: "tax",
      country_code: "SA",
      rate_bps: null,
      inclusion: "exclusive",
      rounding: "half_even",
      applies_to_platform_charges: false,
    },
    commission: { component_id: "commission", fixed_minor: null, rate_bps: null, rounding: "half_even", taxable: false },
    payee_fees: [],
  }),
);
