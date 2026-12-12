/**
 * Structured addresses — a shape and a validator, deliberately not a table.
 *
 * CORE holds reference geography (country → region → city → district). An
 * address is a caller's fact about one place; no CORE requirement yet says
 * CORE must store one, so this module stores nothing. It gives both products
 * one validated shape to agree on, so an address written by MARKET and read by
 * MOVE means the same thing.
 *
 * The Saudi rules are the published National Address components (Saudi Post /
 * SPL, https://splonline.com.sa/en/national-address-1/, read 2026-12-13):
 * building number — 4 digits; street; secondary (additional) number — 4
 * digits; district; postal code — 5 digits; city; and the short address of
 * 4 letters and 4 digits. Nothing beyond what that page states is enforced:
 * whether a code *exists* is a lookup against a licensed source (the SPL
 * National Address API), which CORE does not have; see
 * docs/geography-registry.md §External data required.
 */

/** A structured address. Country-specific parts are optional at this level. */
export interface StructuredAddress {
  country_code: string;
  /** CORE `city_id` when the city is in the reference data. */
  city_id: string | null;
  /** CORE `district_id` when the district is in the reference data. */
  district_id: string | null;
  city_name: string | null;
  district_name: string | null;
  street: string | null;
  building_number: string | null;
  additional_number: string | null;
  postal_code: string | null;
  /** Saudi National Address short address, e.g. four letters and four digits. */
  short_address: string | null;
}

const ARABIC_INDIC = /[\u0660-\u0669]/g;
const EASTERN_ARABIC_INDIC = /[\u06F0-\u06F9]/g;

/**
 * Normalises digits to ASCII and removes spaces. Arabic-Indic digits are the
 * same numbers; a comparison on the raw string would treat them as different.
 */
export function normaliseDigits(value: string): string {
  return value
    .replace(ARABIC_INDIC, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(EASTERN_ARABIC_INDIC, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\s+/g, "");
}

/** Normalises a short address: ASCII digits, no spaces, upper-case letters. */
export function normaliseShortAddress(value: string): string {
  return normaliseDigits(value).toUpperCase();
}

/**
 * Everything wrong with a Saudi National Address, as published by SPL.
 * Fields that are `null` are reported only where the address cannot be one
 * without them: either a short address, or building number + postal code +
 * city.
 */
export function saudiNationalAddressProblems(address: StructuredAddress): string[] {
  const problems: string[] = [];
  if (address.country_code !== "SA") problems.push("country_code must be SA for a Saudi National Address");
  const digits = (value: string | null, length: number, field: string) => {
    if (value === null) return;
    if (!new RegExp(`^[0-9]{${length}}$`).test(normaliseDigits(value))) {
      problems.push(`${field} must be ${length} digits`);
    }
  };
  digits(address.building_number, 4, "building_number");
  digits(address.additional_number, 4, "additional_number");
  digits(address.postal_code, 5, "postal_code");
  if (address.short_address !== null && !/^[A-Z]{4}[0-9]{4}$/.test(normaliseShortAddress(address.short_address))) {
    problems.push("short_address must be 4 letters followed by 4 digits");
  }
  const hasCity = address.city_id !== null || (address.city_name !== null && address.city_name.trim() !== "");
  const full = address.building_number !== null && address.postal_code !== null && hasCity;
  if (address.short_address === null && !full) {
    problems.push("needs a short_address, or building_number, postal_code and a city");
  }
  for (const field of ["street", "city_name", "district_name"] as const) {
    const value = address[field];
    if (value !== null && value.trim() === "") problems.push(`${field} must be null or non-empty`);
  }
  return problems;
}
