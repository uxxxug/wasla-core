/**
 * The books' computation layer (ADR 0029 §4, §6): currency exponents, explicit
 * rounding, the configurable charge engine and the journal templates — and,
 * on both backends, that what they produce posts as balanced journals.
 *
 * Every rate in this file is a TEST FIXTURE. None is a WASLA price, fee,
 * commission or tax rate; every fixture schedule carries `non_production`
 * provenance with source `test-fixture`, except the one approval fixture,
 * which exists to prove production mode accepts a complete approval record
 * and whose approver is a test name.
 */
import { afterAll, describe, expect, it } from "vitest";
import { FixedClock } from "../src/platform/clock.js";
import { memoryPersistence, postgresPersistence, type Persistence } from "../src/platform/persistence/backends.js";
import {
  CURRENCY_EXPONENTS,
  CurrencyError,
  currencyExponent,
  formatMinor,
  parseMajor,
  parseMinorText,
} from "../src/modules/books/currency.js";
import { ROUNDING_MODES, RoundingError, allocate, applyBps, divideRounded, prorate, type RoundingMode } from "../src/modules/books/rounding.js";
import {
  ChargeRefusal,
  SHIPPED_CHARGE_SCHEDULE_TEMPLATES,
  computeCharge,
  type ChargeBreakdown,
  type ChargeSchedule,
} from "../src/modules/books/charges.js";
import {
  PostingTemplateError,
  bindAccounts,
  captureLines,
  disputeOpenedLines,
  payoutLines,
  settlementLines,
  standing,
  unwindLines,
  type PostingRole,
  type RoleLine,
} from "../src/modules/books/postings.js";
import { FinanceBooksService } from "../src/modules/books/service.js";
import type { FinanceAccountKind, FinanceBook } from "../src/modules/books/domain.js";
import { approvedProvenance, nonProduction } from "../src/modules/money/policy.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const INT8_MAX = 2n ** 63n - 1n;

function refusal(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof ChargeRefusal || error instanceof CurrencyError || error instanceof RoundingError || error instanceof PostingTemplateError) {
      return error.code;
    }
    throw error;
  }
  throw new Error("expected a refusal; the computation was accepted");
}

/** A deterministic PRNG (mulberry32), so a failing fuzz case is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function big(random: () => number, max: bigint): bigint {
  // Up to 64 random bits, reduced; fine for a fuzz distribution.
  const hi = BigInt(Math.floor(random() * 2 ** 32));
  const lo = BigInt(Math.floor(random() * 2 ** 32));
  return ((hi << 32n) | lo) % (max + 1n);
}

const FIXTURE = nonProduction("test-fixture", "test values only; not a WASLA rate");

/** A Market-shaped sale with every component in play. TEST FIXTURE VALUES. */
function marketFixture(overrides: Partial<ChargeSchedule> = {}): ChargeSchedule {
  return {
    schedule_id: "fixture-market-sale",
    book: "market",
    currency: "SAR",
    provenance: FIXTURE,
    discounts: [
      { component_id: "coupon", funded_by: "platform", fixed_minor: 500n, rate_bps: 0n, rounding: "half_even" },
      { component_id: "store-promo", funded_by: "payee", fixed_minor: 0n, rate_bps: 1_000n, rounding: "half_up" },
    ],
    customer_fees: [{ component_id: "service-fee", fixed_minor: 100n, rate_bps: 150n, rounding: "half_even", taxable: true }],
    tax: {
      component_id: "vat",
      country_code: "SA",
      rate_bps: 1_234n,
      inclusion: "exclusive",
      rounding: "half_even",
      applies_to_platform_charges: true,
    },
    commission: { component_id: "commission", fixed_minor: 50n, rate_bps: 777n, rounding: "half_even", taxable: true },
    payee_fees: [{ component_id: "payout-fee", fixed_minor: 25n, rate_bps: 10n, rounding: "ceiling", taxable: false }],
    ...overrides,
  };
}

function conserved(b: ChargeBreakdown): boolean {
  return b.customer_total_minor + b.platform_discount_minor === b.payee_net_minor + b.commission_minor + b.fee_minor + b.tax_minor;
}

describe("currency exponents", () => {
  it("records ISO 4217 minor units, including the three-decimal Gulf currencies and zero-decimal ones", () => {
    expect(currencyExponent("SAR")).toBe(2);
    expect(currencyExponent("KWD")).toBe(3);
    expect(currencyExponent("BHD")).toBe(3);
    expect(currencyExponent("OMR")).toBe(3);
    expect(currencyExponent("JPY")).toBe(0);
    expect(Object.isFrozen(CURRENCY_EXPONENTS)).toBe(true);
  });

  it("refuses a currency it has no exponent for, and an inherited property name", () => {
    expect(refusal(() => currencyExponent("XYZ"))).toBe("unknown_currency");
    expect(refusal(() => currencyExponent("constructor"))).toBe("unknown_currency");
  });

  it("parses and formats major amounts exactly, digit for digit", () => {
    expect(parseMajor("12.345", "KWD")).toBe(12_345n);
    expect(parseMajor("12.3", "KWD")).toBe(12_300n);
    expect(parseMajor("0.01", "SAR")).toBe(1n);
    expect(parseMajor("-7", "SAR")).toBe(-700n);
    expect(parseMajor("1500", "JPY")).toBe(1_500n);
    expect(formatMinor(12_345n, "KWD")).toBe("12.345");
    expect(formatMinor(5n, "SAR")).toBe("0.05");
    expect(formatMinor(-700n, "SAR")).toBe("-7.00");
    expect(formatMinor(1_500n, "JPY")).toBe("1500");
    for (const minor of [0n, 1n, 99n, 100n, MAX_SAFE, MAX_SAFE + 2n, INT8_MAX, -INT8_MAX]) {
      expect(parseMajor(formatMinor(minor, "KWD"), "KWD")).toBe(minor);
    }
  });

  it("refuses more decimals than the currency has instead of rounding them away", () => {
    expect(refusal(() => parseMajor("1.005", "SAR"))).toBe("too_many_decimals");
    expect(refusal(() => parseMajor("1.5", "JPY"))).toBe("too_many_decimals");
    for (const bad of ["", "1e3", "01", "1.", ".5", "+1", " 1", "1,000", "NaN"]) {
      expect(refusal(() => parseMajor(bad, "SAR")), bad).toBe("invalid_amount_text");
    }
  });

  it("carries minor units as decimal strings past MAX_SAFE_INTEGER, bounded by int8", () => {
    expect(parseMinorText("9007199254740993")).toBe(MAX_SAFE + 2n);
    expect(parseMinorText(INT8_MAX.toString())).toBe(INT8_MAX);
    expect(refusal(() => parseMinorText((INT8_MAX + 1n).toString()))).toBe("amount_out_of_range");
    expect(refusal(() => parseMajor("92233720368547758.08", "SAR"))).toBe("amount_out_of_range");
    for (const bad of ["-0", "1.0", "0x10", "", "007"]) expect(refusal(() => parseMinorText(bad)), bad).toBe("invalid_amount_text");
  });
});

describe("explicit rounding", () => {
  // value / 10, for the classic table of ties and non-ties, both signs.
  const TABLE: Record<RoundingMode, Record<string, bigint>> = {
    half_even: { "25": 2n, "35": 4n, "26": 3n, "24": 2n, "-25": -2n, "-35": -4n, "-26": -3n },
    half_up: { "25": 3n, "35": 4n, "26": 3n, "24": 2n, "-25": -3n, "-35": -4n, "-26": -3n },
    half_down: { "25": 2n, "35": 3n, "26": 3n, "24": 2n, "-25": -2n, "-35": -3n, "-26": -3n },
    down: { "25": 2n, "35": 3n, "26": 2n, "24": 2n, "-25": -2n, "-35": -3n, "-26": -2n },
    up: { "25": 3n, "35": 4n, "26": 3n, "24": 3n, "-25": -3n, "-35": -4n, "-26": -3n },
    floor: { "25": 2n, "35": 3n, "26": 2n, "24": 2n, "-25": -3n, "-35": -4n, "-26": -3n },
    ceiling: { "25": 3n, "35": 4n, "26": 3n, "24": 3n, "-25": -2n, "-35": -3n, "-26": -2n },
  };

  it("rounds every mode as named, for ties and non-ties, both signs and a negative divisor", () => {
    for (const mode of ROUNDING_MODES) {
      for (const [value, expected] of Object.entries(TABLE[mode])) {
        expect(divideRounded(BigInt(value), 10n, mode), `${mode} ${value}/10`).toBe(expected);
        expect(divideRounded(-BigInt(value), -10n, mode), `${mode} -${value}/-10`).toBe(expected);
      }
      expect(divideRounded(40n, 10n, mode)).toBe(4n);
    }
  });

  it("is exact beyond MAX_SAFE_INTEGER, where floating point is not", () => {
    const amount = MAX_SAFE * 100n + 50n; // ≈ 9e17 minor units
    expect(applyBps(amount, 1_500n, "half_even")).toBe((amount * 1_500n) / 10_000n + 0n);
    // 2^53 + 1 is not a double; a float computation would lose the 1.
    expect(applyBps(MAX_SAFE + 2n, 10_000n, "half_even")).toBe(MAX_SAFE + 2n);
    expect(BigInt(Number(MAX_SAFE + 2n))).not.toBe(MAX_SAFE + 2n);
  });

  it("refuses an unknown mode and a zero divisor", () => {
    expect(refusal(() => divideRounded(1n, 2n, "bankers" as RoundingMode))).toBe("invalid_rounding");
    expect(refusal(() => divideRounded(1n, 0n, "half_even"))).toBe("division_by_zero");
  });

  it("prorates within the period only", () => {
    expect(prorate(3_000n, 10n, 30n, "half_even")).toBe(1_000n);
    expect(prorate(1_000n, 1n, 3n, "half_even")).toBe(333n);
    expect(prorate(1_000n, 2n, 3n, "half_even")).toBe(667n);
    expect(refusal(() => prorate(1_000n, 4n, 3n, "half_even"))).toBe("invalid_allocation");
    expect(refusal(() => prorate(1_000n, 1n, 0n, "half_even"))).toBe("invalid_allocation");
  });

  it("allocates exactly, deterministically, largest remainder first and ties to the earlier index", () => {
    expect(allocate(100n, [1n, 1n, 1n])).toEqual([34n, 33n, 33n]);
    expect(allocate(-100n, [1n, 1n, 1n])).toEqual([-34n, -33n, -33n]);
    expect(allocate(5n, [0n, 1n, 0n])).toEqual([0n, 5n, 0n]);
    expect(allocate(INT8_MAX, [1n, 2n])).toEqual([INT8_MAX / 3n, INT8_MAX - INT8_MAX / 3n]);
    const random = rng(7);
    for (let i = 0; i < 500; i += 1) {
      const total = big(random, INT8_MAX);
      const weights = Array.from({ length: 1 + Math.floor(random() * 6) }, () => big(random, 10n ** 12n) + 1n);
      const parts = allocate(total, weights);
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
      const sum = weights.reduce((a, b) => a + b, 0n);
      parts.forEach((part, index) => {
        const exact = (total * weights[index]!) / sum;
        expect(part === exact || part === exact + 1n).toBe(true);
      });
    }
    expect(refusal(() => allocate(1n, []))).toBe("invalid_allocation");
    expect(refusal(() => allocate(1n, [0n, 0n]))).toBe("invalid_allocation");
    expect(refusal(() => allocate(1n, [-1n, 2n]))).toBe("invalid_allocation");
  });
});

describe("the charge engine", () => {
  it("computes every stage of a sale, by hand, and conserves money", () => {
    const b = computeCharge(marketFixture(), 100_000n, "sandbox");
    // coupon 500 (platform), then 10% of 99 500 = 9 950 (payee, half_up)
    expect(b.discounts.map((d) => [d.component_id, d.basis_minor, d.amount_minor])).toEqual([
      ["coupon", 100_000n, 500n],
      ["store-promo", 99_500n, 9_950n],
    ]);
    expect(b.price_minor).toBe(89_550n);
    // service fee 100 + 1.5% of 89 550 = 1 343.25 → 1 343
    expect(b.customer_fee_minor).toBe(1_443n);
    // VAT 12.34% (fixture) of 89 550 + 1 443 = 90 993 → 11 228.5362 → 11 229
    expect(b.customer_taxable_minor).toBe(90_993n);
    expect(b.customer_tax_minor).toBe(11_229n);
    expect(b.customer_total_minor).toBe(89_550n + 1_443n + 11_229n);
    // payee revenue: base − payee discount (platform's coupon does not reduce it)
    expect(b.payee_revenue_minor).toBe(90_050n);
    // commission 50 + 7.77% of 90 050 = 6 996.885 → 6 997 → 7 047
    expect(b.commission_minor).toBe(7_047n);
    // payout fee 25 + 0.1% of 90 050 = 90.05 → ceiling 91 → 116
    expect(b.payee_fee_minor).toBe(116n);
    // tax on taxable platform charges (commission only): 12.34% of 7 047 = 869.6 → 870
    expect(b.platform_charge_tax_minor).toBe(870n);
    expect(b.payee_net_minor).toBe(90_050n - 7_047n - 116n - 870n);
    expect(conserved(b)).toBe(true);
  });

  it("extracts inclusive tax from inside the price and keeps the customer total at the price", () => {
    const schedule = marketFixture({
      discounts: [],
      customer_fees: [],
      payee_fees: [],
      commission: null,
      tax: { component_id: "vat", country_code: "SA", rate_bps: 1_500n, inclusion: "inclusive", rounding: "half_even", applies_to_platform_charges: false },
    });
    const b = computeCharge(schedule, 11_500n, "sandbox");
    expect(b.customer_tax_minor).toBe(1_500n);
    expect(b.customer_total_minor).toBe(11_500n);
    expect(b.payee_net_minor).toBe(10_000n);
    expect(conserved(b)).toBe(true);
  });

  it("splits inclusive tax between the price and a taxable fee and still conserves", () => {
    const schedule = marketFixture({
      tax: { component_id: "vat", country_code: "SA", rate_bps: 1_500n, inclusion: "inclusive", rounding: "half_even", applies_to_platform_charges: true },
    });
    for (const base of [500n, 501n, 833n, 100_000n, 123_456_789n]) {
      const b = computeCharge(schedule, base, "sandbox");
      expect(conserved(b), `base ${base}`).toBe(true);
      expect(b.customer_fee_tax_inside_minor >= 0n).toBe(true);
    }
  });

  it("refuses a discount larger than what remains, sequentially, rather than capping it", () => {
    const schedule = marketFixture({
      discounts: [
        { component_id: "half", funded_by: "payee", fixed_minor: 0n, rate_bps: 5_000n, rounding: "half_even" },
        { component_id: "big", funded_by: "platform", fixed_minor: 600n, rate_bps: 0n, rounding: "half_even" },
      ],
    });
    expect(computeCharge(schedule, 1_200n, "sandbox").price_minor).toBe(0n);
    expect(refusal(() => computeCharge(schedule, 1_000n, "sandbox"))).toBe("discount_exceeds_base");
  });

  it("refuses charges that exceed the payee's revenue", () => {
    const schedule = marketFixture({
      commission: { component_id: "commission", fixed_minor: 1_000_000n, rate_bps: 0n, rounding: "half_even", taxable: false },
    });
    expect(refusal(() => computeCharge(schedule, 10_000n, "sandbox"))).toBe("charges_exceed_revenue");
  });

  it("applies a banded commission to the whole revenue and validates the bands", () => {
    const tiered = (tiers: { up_to_minor: bigint | null; rate_bps: bigint | null }[], rate_bps: bigint | null = null) =>
      marketFixture({
        discounts: [],
        customer_fees: [],
        payee_fees: [],
        tax: null,
        commission: { component_id: "commission", fixed_minor: 0n, rate_bps, tiers, rounding: "half_even", taxable: false },
      });
    const bands = [
      { up_to_minor: 10_000n, rate_bps: 1_000n },
      { up_to_minor: null, rate_bps: 500n },
    ];
    expect(computeCharge(tiered(bands), 10_000n, "sandbox").commission_minor).toBe(1_000n);
    expect(computeCharge(tiered(bands), 10_001n, "sandbox").commission_minor).toBe(500n);
    expect(refusal(() => computeCharge(tiered(bands, 100n), 1n, "sandbox"))).toBe("invalid_tiering");
    expect(refusal(() => computeCharge(tiered([]), 1n, "sandbox"))).toBe("invalid_tiering");
    expect(refusal(() => computeCharge(tiered([{ up_to_minor: null, rate_bps: 1n }, { up_to_minor: 5n, rate_bps: 1n }]), 1n, "sandbox"))).toBe("invalid_tiering");
    expect(refusal(() => computeCharge(tiered([{ up_to_minor: 5n, rate_bps: 1n }]), 6n, "sandbox"))).toBe("invalid_tiering");
    expect(refusal(() => computeCharge(tiered([{ up_to_minor: null, rate_bps: null }]), 6n, "sandbox"))).toBe("missing_rate");
  });

  it("refuses every shipped template: nothing in them is decided", () => {
    expect(SHIPPED_CHARGE_SCHEDULE_TEMPLATES.map((t) => t.book)).toEqual(["market", "move_pro", "trust"]);
    for (const template of SHIPPED_CHARGE_SCHEDULE_TEMPLATES) {
      expect(template.provenance.status).toBe("non_production");
      expect(refusal(() => computeCharge(template, 1_000n, "sandbox"))).toBe("missing_rate");
      expect(refusal(() => computeCharge(template, 1_000n, "production"))).toBe("unapproved_in_production");
    }
    const numbers: unknown[] = [];
    const walk = (value: unknown): void => {
      if (typeof value === "number" || typeof value === "bigint") numbers.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(SHIPPED_CHARGE_SCHEDULE_TEMPLATES);
    expect(numbers, "a shipped template holds a rate").toEqual([]);
  });

  it("is refused in production without an owner approval record, and accepted with a complete one", () => {
    expect(refusal(() => computeCharge(marketFixture(), 1_000n, "production"))).toBe("unapproved_in_production");
    const incomplete = { ...approvedProvenance({ source: "test", approved_by: "", approval_reference: "x", approved_at: "2026-12-13T00:00:00Z" }) };
    expect(refusal(() => computeCharge(marketFixture({ provenance: incomplete }), 1_000n, "production"))).toBe("incomplete_approval");
    const approved = approvedProvenance({
      source: "test-fixture",
      approved_by: "test-approver",
      approval_reference: "TEST-ONLY-0001",
      approved_at: "2026-12-13T00:00:00Z",
    });
    expect(computeCharge(marketFixture({ provenance: approved }), 1_000n, "production").mode).toBe("production");
  });

  it("refuses malformed schedules and inputs with a named reason", () => {
    expect(refusal(() => computeCharge(marketFixture({ currency: "XYZ" }), 1n, "sandbox"))).toBe("unknown_currency");
    expect(refusal(() => computeCharge(marketFixture({ book: "ledger" as FinanceBook }), 1n, "sandbox"))).toBe("unknown_book");
    expect(refusal(() => computeCharge(marketFixture(), 1 as unknown as bigint, "sandbox"))).toBe("invalid_amount");
    expect(refusal(() => computeCharge(marketFixture(), -1n, "sandbox"))).toBe("invalid_amount");
    expect(refusal(() => computeCharge(marketFixture(), INT8_MAX + 1n, "sandbox"))).toBe("amount_out_of_range");
    const dup = marketFixture({
      customer_fees: [{ component_id: "vat", fixed_minor: 0n, rate_bps: 0n, rounding: "half_even", taxable: false }],
    });
    expect(refusal(() => computeCharge(dup, 1n, "sandbox"))).toBe("invalid_schedule");
    const badRounding = marketFixture({
      payee_fees: [{ component_id: "f", fixed_minor: 0n, rate_bps: 1n, rounding: "nearest" as RoundingMode, taxable: false }],
    });
    expect(refusal(() => computeCharge(badRounding, 1n, "sandbox"))).toBe("invalid_rounding");
    const nullFee = marketFixture({
      customer_fees: [{ component_id: "f", fixed_minor: null, rate_bps: 0n, rounding: "half_even", taxable: false }],
    });
    expect(refusal(() => computeCharge(nullFee, 1n, "sandbox"))).toBe("missing_rate");
    const negativeRate = marketFixture({
      customer_fees: [{ component_id: "f", fixed_minor: 0n, rate_bps: -1n, rounding: "half_even", taxable: false }],
    });
    expect(refusal(() => computeCharge(negativeRate, 1n, "sandbox"))).toBe("invalid_rate");
    expect(refusal(() => computeCharge(marketFixture({ tax: { ...marketFixture().tax!, country_code: "Saudi" } }), 1n, "sandbox"))).toBe("invalid_schedule");
  });

  it("stays exact and conserving past MAX_SAFE_INTEGER, and refuses a total past int8", () => {
    for (const base of [MAX_SAFE - 1n, MAX_SAFE, MAX_SAFE + 1n, MAX_SAFE + 2n, 2n ** 60n + 12_345n]) {
      const b = computeCharge(marketFixture(), base, "sandbox");
      expect(conserved(b), `base ${base}`).toBe(true);
      // An independent recomputation of the first discount stage.
      expect(b.discounts[1]!.amount_minor).toBe(divideRounded((base - 500n) * 1_000n, 10_000n, "half_up"));
    }
    // A fee of 100% on the largest int8 price pushes the customer total past int8.
    const heavy = marketFixture({
      discounts: [],
      tax: null,
      commission: null,
      payee_fees: [],
      customer_fees: [{ component_id: "f", fixed_minor: 0n, rate_bps: 10_000n, rounding: "half_even", taxable: false }],
    });
    expect(refusal(() => computeCharge(heavy, INT8_MAX, "sandbox"))).toBe("amount_out_of_range");
  });

  it("conserves money for every random schedule and base (seeded fuzz)", () => {
    const random = rng(2026);
    const modes = ROUNDING_MODES;
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    let computed = 0;
    for (let i = 0; i < 2_000; i += 1) {
      const schedule = marketFixture({
        discounts: Array.from({ length: Math.floor(random() * 3) }, (_, n) => ({
          component_id: `d${n}`,
          funded_by: pick(["payee", "platform"] as const),
          fixed_minor: big(random, 1_000n),
          rate_bps: big(random, 3_000n),
          rounding: pick(modes),
        })),
        customer_fees: Array.from({ length: Math.floor(random() * 3) }, (_, n) => ({
          component_id: `cf${n}`,
          fixed_minor: big(random, 1_000n),
          rate_bps: big(random, 1_000n),
          rounding: pick(modes),
          taxable: random() < 0.5,
        })),
        tax:
          random() < 0.2
            ? null
            : {
                component_id: "vat",
                country_code: "SA",
                rate_bps: big(random, 3_000n),
                inclusion: pick(["exclusive", "inclusive"] as const),
                rounding: pick(modes),
                applies_to_platform_charges: random() < 0.5,
              },
        commission:
          random() < 0.2
            ? null
            : { component_id: "commission", fixed_minor: big(random, 500n), rate_bps: big(random, 2_000n), rounding: pick(modes), taxable: random() < 0.5 },
        payee_fees: Array.from({ length: Math.floor(random() * 2) }, (_, n) => ({
          component_id: `mf${n}`,
          fixed_minor: big(random, 300n),
          rate_bps: big(random, 300n),
          rounding: pick(modes),
          taxable: random() < 0.5,
        })),
      });
      const base = random() < 0.1 ? big(random, 2n ** 62n) : big(random, 10_000_000n);
      let b: ChargeBreakdown;
      try {
        b = computeCharge(schedule, base, "sandbox");
      } catch (error) {
        if (error instanceof ChargeRefusal && ["discount_exceeds_base", "charges_exceed_revenue"].includes(error.code)) continue;
        throw error;
      }
      computed += 1;
      expect(conserved(b), `case ${i}`).toBe(true);
      expect(b.payee_net_minor >= 0n && b.customer_total_minor >= 0n && b.tax_minor >= 0n).toBe(true);
      // The capture template balances whatever the engine produced.
      if (b.customer_total_minor + b.platform_discount_minor > 0n) {
        expect(captureLines(b).reduce((s, l) => s + l.amount_minor, 0n)).toBe(0n);
      }
    }
    expect(computed, "the fuzz exercised too few accepted cases").toBeGreaterThan(1_000);
  });
});

describe("journal templates", () => {
  const sum = (lines: readonly RoleLine[]) => lines.reduce((s, l) => s + l.amount_minor, 0n);
  const role = (lines: readonly RoleLine[], r: PostingRole) => lines.find((l) => l.role === r)?.amount_minor ?? 0n;

  it("posts a capture as clearing in, owed out, balanced, no zero lines", () => {
    const b = computeCharge(marketFixture(), 100_000n, "sandbox");
    const lines = captureLines(b);
    expect(sum(lines)).toBe(0n);
    expect(role(lines, "clearing")).toBe(b.customer_total_minor);
    expect(role(lines, "discounts")).toBe(500n);
    expect(role(lines, "payee")).toBe(-b.payee_net_minor);
    expect(lines.every((l) => l.amount_minor !== 0n)).toBe(true);
  });

  it("lands a series of partial refunds exactly on the capture, never a unit over (seeded fuzz)", () => {
    const random = rng(99);
    for (let i = 0; i < 300; i += 1) {
      const b = computeCharge(marketFixture(), 1_000n + big(random, 10n ** 9n), "sandbox");
      const capture = captureLines(b);
      const refunds: RoleLine[][] = [];
      let left = b.customer_total_minor;
      while (left > 0n) {
        const amount = random() < 0.3 ? left : 1n + big(random, left - 1n);
        const refund = unwindLines(standing(capture, ...refunds), amount);
        expect(sum(refund)).toBe(0n);
        refunds.push(refund);
        left -= amount;
        // No line ever unwinds past what the capture put there.
        for (const line of standing(capture, ...refunds)) {
          const original = role(capture, line.role);
          expect(original === 0n || line.amount_minor === 0n || Math.sign(Number(line.amount_minor)) === Math.sign(Number(original))).toBe(true);
        }
      }
      expect(standing(capture, ...refunds).every((l) => l.amount_minor === 0n), `case ${i}`).toBe(true);
      expect(refusal(() => unwindLines(standing(capture, ...refunds), 1n))).toBe("exceeds_remaining");
    }
  });

  it("refuses to refund more than remains", () => {
    const capture = captureLines(computeCharge(marketFixture(), 10_000n, "sandbox"));
    expect(refusal(() => unwindLines(capture, role(capture, "clearing") + 1n))).toBe("exceeds_remaining");
    expect(refusal(() => unwindLines(capture, 0n))).toBe("invalid_amount");
  });

  it("models a dispute opened then lost, a provider settlement and a payout, each balanced", () => {
    const capture = captureLines(computeCharge(marketFixture(), 10_000n, "sandbox"));
    const opened = disputeOpenedLines(1_000n);
    expect(opened).toEqual([
      { role: "disputes", amount_minor: 1_000n },
      { role: "clearing", amount_minor: -1_000n },
    ]);
    // Lost: the withheld money is gone; the sale unwinds proportionally out of `disputes`.
    const lost = unwindLines(capture, 1_000n, "disputes");
    expect(sum(lost)).toBe(0n);
    expect(role(standing(opened, lost), "disputes")).toBe(0n);
    expect(settlementLines(9_000n, 90n)).toEqual([
      { role: "collected", amount_minor: 8_910n },
      { role: "fees", amount_minor: 90n },
      { role: "clearing", amount_minor: -9_000n },
    ]);
    expect(refusal(() => settlementLines(100n, 101n))).toBe("invalid_amount");
    expect(sum(payoutLines(5_000n))).toBe(0n);
  });

  it("binds roles to accounts, merging roles that share one and refusing an unbound role", () => {
    const lines = captureLines(computeCharge(marketFixture(), 10_000n, "sandbox"));
    expect(refusal(() => bindAccounts(lines, { clearing: "a" }))).toBe("unbound_role");
    const bound = bindAccounts(lines, { clearing: "c", discounts: "d", payee: "m", commission: "p", fees: "p", tax: "t" });
    expect(bound.find((l) => l.account_id === "p")!.amount_minor).toBe(role(lines, "commission") + role(lines, "fees"));
    expect(bound.reduce((s, l) => s + l.amount_minor, 0n)).toBe(0n);
  });
});

// ---- posted into the real books, on both backends ---------------------------

let pool: import("pg").Pool | undefined;
afterAll(async () => {
  await pool?.end();
});

const backends = [
  { name: "memory", enabled: true, make: async (): Promise<Persistence> => memoryPersistence(new FixedClock(START)) },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make(): Promise<Persistence> {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 12 });
      }
      await pool.query("truncate finance_journal_line, finance_journal, finance_account restart identity cascade");
      return postgresPersistence(pool as never, new FixedClock(START));
    },
  },
];

const ROLE_KINDS: Record<PostingRole, FinanceAccountKind> = {
  clearing: "clearing",
  collected: "collected",
  payee: "payable",
  commission: "commission",
  fees: "fees",
  tax: "tax",
  discounts: "discounts",
  refunds: "refunds",
  disputes: "disputes",
};

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`charges posted into the books (${backend.name})`, () => {
    async function open(store: Persistence, book: FinanceBook, currency = "SAR") {
      const books = new FinanceBooksService(store.books, store.boundary, new FixedClock(START));
      const accounts: Partial<Record<PostingRole, string>> = {};
      for (const [r, kind] of Object.entries(ROLE_KINDS) as [PostingRole, FinanceAccountKind][]) {
        accounts[r] = (await books.openAccount({ book, kind, code: `${book}:${r}`, currency })).account_id;
      }
      return { books, accounts };
    }

    it("posts a capture, two partial refunds and a full unwind; the trial balance returns to zero", async () => {
      const store = await backend.make();
      const { books, accounts } = await open(store, "market");
      const b = computeCharge(marketFixture(), MAX_SAFE + 1_000n, "sandbox");
      const capture = captureLines(b);
      await books.post({ book: "market", currency: "SAR", idempotency_key: "sale-1", source_reference: "order:1:captured", lines: bindAccounts(capture, accounts) });
      const r1 = unwindLines(capture, 12_345n);
      await books.post({ book: "market", currency: "SAR", idempotency_key: "sale-1:refund:1", source_reference: "order:1:refund:1", lines: bindAccounts(r1, accounts) });
      const r2 = unwindLines(standing(capture, r1), b.customer_total_minor - 12_345n);
      await books.post({ book: "market", currency: "SAR", idempotency_key: "sale-1:refund:2", source_reference: "order:1:refund:2", lines: bindAccounts(r2, accounts) });
      const [trial] = await books.trialBalance("market");
      expect(trial!.total_minor).toBe(0n);
      expect(trial!.accounts.every((a) => a.balance_minor === 0n)).toBe(true);
      expect((await books.verifyChain("market")).ok).toBe(true);
    });

    it("keeps each product's postings in its own book: a Market charge cannot bind a Move Pro account", async () => {
      const store = await backend.make();
      const market = await open(store, "market");
      const move = await open(store, "move_pro");
      const lines = captureLines(computeCharge(marketFixture(), 10_000n, "sandbox"));
      const crossed = bindAccounts(lines, { ...market.accounts, payee: move.accounts.payee! });
      await expect(
        market.books.post({ book: "market", currency: "SAR", idempotency_key: "x", source_reference: "order:x", lines: crossed }),
      ).rejects.toMatchObject({ code: "account_in_other_book" });
      expect(await market.books.trialBalance("move_pro")).toEqual([
        expect.objectContaining({ total_minor: 0n }),
      ]);
    });

    it("posts one journal for a retried charge, however many times it is retried concurrently", async () => {
      const store = await backend.make();
      const { books, accounts } = await open(store, "trust");
      const schedule = marketFixture({ book: "trust" });
      const lines = bindAccounts(captureLines(computeCharge(schedule, 77_777n, "sandbox")), accounts);
      const outcomes = await Promise.all(
        Array.from({ length: 8 }, () =>
          books.post({ book: "trust", currency: "SAR", idempotency_key: "retry-me", source_reference: "verification:1", lines }),
        ),
      );
      expect(new Set(outcomes.map((o) => o.journal.journal_id)).size).toBe(1);
      expect(outcomes.filter((o) => !o.replayed)).toHaveLength(1);
      expect((await books.verifyChain("trust")) ).toMatchObject({ ok: true, length: 1 });
    });
  });
}
