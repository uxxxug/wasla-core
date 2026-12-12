/**
 * The Saudi reference geography registry, as data CORE can seed.
 *
 * The first launch covers the whole Kingdom, not a handful of cities, so the
 * region layer has to exist before any city or service area can hang off it.
 * This module holds only what is documented: the thirteen administrative
 * regions of ISO 3166-2:SA and their Arabic and English names. It deliberately
 * contains **no cities, no districts, no coordinates and no service areas** —
 * those need a licensed, dated source, and inventing them would put fiction
 * into reference data both products resolve against.
 *
 * `provenance` is part of the data rather than a comment so an importer can
 * record which edition of which standard a row came from, and a later refresh
 * can tell what changed instead of overwriting silently.
 */

export interface RegistryProvenance {
  /** The standard the codes and names come from. */
  source: string;
  /** The edition or retrieval date the snapshot reflects. */
  edition: string;
  /** What this snapshot deliberately does not contain. */
  scope: string;
}

export interface RegionRecord {
  /** ISO 3166-2 code, e.g. `SA-01`. Stable and unique inside the country. */
  code: string;
  /** Arabic name, which is what `region.name` stores. */
  name_ar: string;
  /** English name, carried for bilingual consumers. */
  name_en: string;
}

export interface CountryRecord {
  country_code: string;
  name_ar: string;
  name_en: string;
  default_currency: string;
  default_locale: string;
  default_timezone: string;
}

export interface GeographyRegistry {
  version: string;
  provenance: RegistryProvenance;
  country: CountryRecord;
  regions: readonly RegionRecord[];
}

/** ISO 3166-2:SA — thirteen regions, codes SA-01…SA-12 and SA-14. */
export const SAUDI_REGIONS: readonly RegionRecord[] = [
  { code: "SA-01", name_ar: "الرياض", name_en: "Riyadh" },
  { code: "SA-02", name_ar: "مكة المكرمة", name_en: "Makkah" },
  { code: "SA-03", name_ar: "المدينة المنورة", name_en: "Madinah" },
  { code: "SA-04", name_ar: "المنطقة الشرقية", name_en: "Eastern Province" },
  { code: "SA-05", name_ar: "القصيم", name_en: "Al-Qassim" },
  { code: "SA-06", name_ar: "حائل", name_en: "Ha'il" },
  { code: "SA-07", name_ar: "تبوك", name_en: "Tabuk" },
  { code: "SA-08", name_ar: "الحدود الشمالية", name_en: "Northern Borders" },
  { code: "SA-09", name_ar: "جازان", name_en: "Jazan" },
  { code: "SA-10", name_ar: "نجران", name_en: "Najran" },
  { code: "SA-11", name_ar: "الباحة", name_en: "Al-Bahah" },
  { code: "SA-12", name_ar: "الجوف", name_en: "Al-Jawf" },
  { code: "SA-14", name_ar: "عسير", name_en: "Asir" },
];

export const SAUDI_GEOGRAPHY: GeographyRegistry = {
  version: "sa.v1",
  provenance: {
    source: "ISO 3166-2:SA",
    edition: "2026-12-12",
    scope:
      "administrative regions only: codes and Arabic/English names; no cities, districts, addresses, coordinates or service areas",
  },
  country: {
    country_code: "SA",
    name_ar: "المملكة العربية السعودية",
    name_en: "Saudi Arabia",
    default_currency: "SAR",
    default_locale: "ar-SA",
    default_timezone: "Asia/Riyadh",
  },
  regions: SAUDI_REGIONS,
};

/**
 * A registry is only usable if its codes are unique and every name is present.
 * Checked on the shipped snapshot by a test, and usable by an importer before
 * it writes anything.
 */
export function registryProblems(registry: GeographyRegistry): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  if (registry.regions.length === 0) problems.push("registry has no regions");
  for (const region of registry.regions) {
    if (!/^[A-Z]{2}-[0-9]{2}$/.test(region.code)) {
      problems.push(`${region.code}: region code is not an ISO 3166-2 code`);
    }
    if (seen.has(region.code)) problems.push(`${region.code}: duplicate region code`);
    seen.add(region.code);
    if (region.name_ar.trim() === "") problems.push(`${region.code}: Arabic name is empty`);
    if (region.name_en.trim() === "") problems.push(`${region.code}: English name is empty`);
  }
  if (!/^[A-Z]{2}$/.test(registry.country.country_code)) {
    problems.push("country_code is not ISO 3166-1 alpha-2");
  }
  if (!/^[A-Z]{3}$/.test(registry.country.default_currency)) {
    problems.push("default_currency is not ISO 4217");
  }
  if (registry.provenance.source.trim() === "" || registry.provenance.edition.trim() === "") {
    problems.push("provenance must name a source and an edition");
  }
  return problems;
}
