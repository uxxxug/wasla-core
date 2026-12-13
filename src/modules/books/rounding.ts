/**
 * Explicit rounding (ADR 0029 §4).
 *
 * A rate applied to an integer of minor units rarely lands on an integer, so
 * every such product is rounded — and *how* is a rule somebody must be able to
 * name. Each charge component therefore carries its own `RoundingMode`; there
 * is no implicit default inside this file. All arithmetic is `bigint`: no
 * floating-point value is ever involved, so the result is the same on every
 * runtime and for every magnitude, including amounts past 2^53 − 1.
 */

export const ROUNDING_MODES = [
  /** Nearest; a tie goes to the even neighbour (banker's rounding). ADR 0029's stated default. */
  "half_even",
  /** Nearest; a tie goes away from zero (commercial rounding). */
  "half_up",
  /** Nearest; a tie goes toward zero. */
  "half_down",
  /** Toward zero (truncation). */
  "down",
  /** Away from zero. */
  "up",
  /** Toward negative infinity. */
  "floor",
  /** Toward positive infinity. */
  "ceiling",
] as const;
export type RoundingMode = (typeof ROUNDING_MODES)[number];

export class RoundingError extends Error {
  constructor(
    readonly code: "invalid_rounding" | "division_by_zero" | "invalid_allocation",
    message: string,
  ) {
    super(message);
    this.name = "RoundingError";
  }
}

export function isRoundingMode(value: unknown): value is RoundingMode {
  return typeof value === "string" && (ROUNDING_MODES as readonly string[]).includes(value);
}

/**
 * `numerator / denominator`, rounded by `mode`. Exact for any sign and size.
 *
 * BigInt division truncates toward zero, so the quotient `q` and remainder `r`
 * satisfy `numerator = q·denominator + r` with `r` carrying numerator's sign.
 * Every mode is decided from `q`, the sign of the true quotient, and the
 * comparison of `2|r|` with `|denominator|` — integers only.
 */
export function divideRounded(numerator: bigint, denominator: bigint, mode: RoundingMode): bigint {
  if (!isRoundingMode(mode)) throw new RoundingError("invalid_rounding", `unknown rounding mode "${String(mode)}"`);
  if (denominator === 0n) throw new RoundingError("division_by_zero", "division by zero");
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  const negative = numerator < 0n !== denominator < 0n;
  const away = negative ? quotient - 1n : quotient + 1n;
  const twice = (remainder < 0n ? -remainder : remainder) * 2n;
  const whole = denominator < 0n ? -denominator : denominator;
  switch (mode) {
    case "down":
      return quotient;
    case "up":
      return away;
    case "floor":
      return negative ? away : quotient;
    case "ceiling":
      return negative ? quotient : away;
    case "half_up":
      return twice >= whole ? away : quotient;
    case "half_down":
      return twice > whole ? away : quotient;
    case "half_even":
      if (twice > whole) return away;
      if (twice < whole) return quotient;
      return quotient % 2n === 0n ? quotient : away;
  }
}

export const BPS_PER_UNIT = 10_000n;

/** `amount × rate_bps / 10 000`, rounded by `mode`. */
export function applyBps(amountMinor: bigint, rateBps: bigint, mode: RoundingMode): bigint {
  return divideRounded(amountMinor * rateBps, BPS_PER_UNIT, mode);
}

/**
 * `amount × part / whole`, rounded by `mode` — proration (a subscription
 * cancelled after `part` of `whole` seconds) and partial refunds use it.
 */
export function prorate(amountMinor: bigint, part: bigint, whole: bigint, mode: RoundingMode): bigint {
  if (whole <= 0n || part < 0n || part > whole) {
    throw new RoundingError("invalid_allocation", `cannot prorate ${part} of ${whole}`);
  }
  return divideRounded(amountMinor * part, whole, mode);
}

/**
 * Splits `total` across `weights` so the parts sum to `total` exactly
 * (largest-remainder / Hamilton method). Each part is first floored; the units
 * left over go one each to the largest remainders, ties to the earlier index.
 * Deterministic, so two processes split the same refund the same way.
 *
 * `total` may be negative (the parts are then the negated split of `-total`);
 * weights must be non-negative and not all zero.
 */
export function allocate(total: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 0) throw new RoundingError("invalid_allocation", "nothing to allocate across");
  let sum = 0n;
  for (const weight of weights) {
    if (typeof weight !== "bigint" || weight < 0n) {
      throw new RoundingError("invalid_allocation", "allocation weights must be non-negative bigints");
    }
    sum += weight;
  }
  if (sum === 0n) throw new RoundingError("invalid_allocation", "allocation weights sum to zero");
  if (total < 0n) return allocate(-total, weights).map((part) => (part === 0n ? 0n : -part));
  const parts = weights.map((weight) => (total * weight) / sum);
  const remainders = weights.map((weight, index) => ({ index, remainder: (total * weight) % sum }));
  let left = total - parts.reduce((a, b) => a + b, 0n);
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index } of remainders) {
    if (left === 0n) break;
    parts[index] = parts[index]! + 1n;
    left -= 1n;
  }
  return parts;
}
