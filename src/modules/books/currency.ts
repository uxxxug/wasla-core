/**
 * Currency exponents (ADR 0029 §4): how many minor units make one major unit.
 *
 * Every amount in the books is an integer of minor units, so the exponent is
 * what turns `12.345 KWD` into `12345` and back. It is ISO 4217's published
 * "minor unit" column, not a choice CORE makes; the table below lists only the
 * currencies a WASLA book can plausibly hold (the GCC, the region and the
 * majors). A currency not listed is refused rather than guessed at — guessing
 * 2 for KWD would silently make every Kuwaiti amount ten times too large.
 *
 * Adding a currency is a code change with a test, never a request field.
 */

export const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = Object.freeze({
  // Gulf Cooperation Council
  SAR: 2,
  AED: 2,
  QAR: 2,
  KWD: 3,
  BHD: 3,
  OMR: 3,
  // Region
  EGP: 2,
  JOD: 3,
  IQD: 3,
  LYD: 3,
  TND: 3,
  // Majors
  USD: 2,
  EUR: 2,
  GBP: 2,
  JPY: 0,
  KRW: 0,
});

export class CurrencyError extends Error {
  constructor(
    readonly code: "unknown_currency" | "invalid_amount_text" | "too_many_decimals" | "amount_out_of_range",
    message: string,
  ) {
    super(message);
    this.name = "CurrencyError";
  }
}

/** The ISO 4217 minor-unit exponent, or a refusal for a currency the table does not hold. */
export function currencyExponent(currency: string): number {
  const exponent = Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, currency)
    ? CURRENCY_EXPONENTS[currency]
    : undefined;
  if (exponent === undefined) {
    throw new CurrencyError("unknown_currency", `currency "${currency}" has no recorded ISO 4217 exponent`);
  }
  return exponent;
}

export function isKnownCurrency(currency: string): boolean {
  return Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, currency);
}

const INT8_MAX = 2n ** 63n - 1n;
const INT8_MIN = -(2n ** 63n);
const MAJOR_TEXT = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const MINOR_TEXT = /^-?(0|[1-9][0-9]*)$/;

/**
 * `"12.345"` KWD → `12345n`. Exact: no floating point is involved, and more
 * decimals than the currency has is refused, never rounded — a caller who
 * sends `1.005 SAR` has a bug CORE must not hide.
 */
export function parseMajor(text: string, currency: string): bigint {
  const exponent = currencyExponent(currency);
  const match = typeof text === "string" ? MAJOR_TEXT.exec(text) : null;
  if (!match) throw new CurrencyError("invalid_amount_text", `"${String(text)}" is not a decimal amount`);
  const [, sign, whole, fraction = ""] = match;
  if (fraction.length > exponent) {
    throw new CurrencyError(
      "too_many_decimals",
      `"${text}" has ${fraction.length} decimals; ${currency} has ${exponent}`,
    );
  }
  const minor = BigInt(whole!) * 10n ** BigInt(exponent) + BigInt(fraction.padEnd(exponent, "0") || "0");
  const signed = sign ? -minor : minor;
  if (signed > INT8_MAX || signed < INT8_MIN) {
    throw new CurrencyError("amount_out_of_range", `"${text}" ${currency} does not fit a bigint column`);
  }
  return signed;
}

/** `12345n` KWD → `"12.345"`. The inverse of `parseMajor`, digit for digit. */
export function formatMinor(minor: bigint, currency: string): string {
  const exponent = currencyExponent(currency);
  const negative = minor < 0n;
  const digits = (negative ? -minor : minor).toString().padStart(exponent + 1, "0");
  const whole = exponent === 0 ? digits : digits.slice(0, -exponent);
  const fraction = exponent === 0 ? "" : `.${digits.slice(-exponent)}`;
  return `${negative ? "-" : ""}${whole}${fraction}`;
}

/**
 * Minor units as they travel over HTTP and in events: a decimal string, so a
 * value past 2^53 − 1 is not rounded by a JSON parser on the way. Refuses
 * anything but a canonical integer that fits `int8`.
 */
export function parseMinorText(text: string): bigint {
  if (typeof text !== "string" || !MINOR_TEXT.test(text) || text === "-0") {
    throw new CurrencyError("invalid_amount_text", `"${String(text)}" is not an integer of minor units`);
  }
  const value = BigInt(text);
  if (value > INT8_MAX || value < INT8_MIN) {
    throw new CurrencyError("amount_out_of_range", `${text} does not fit a bigint column`);
  }
  return value;
}
