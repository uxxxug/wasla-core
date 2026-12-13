/**
 * The geography import format, and the pure half of importing it.
 *
 * Reference geography reaches CORE as a *dataset*: one dated snapshot of one
 * source, with its provenance written into the data rather than a comment.
 * Everything in this file is pure — validation, the content hash, and the plan
 * that compares a dataset with what is stored — so the rules can be tested
 * without a database and the service can apply a plan inside one transaction.
 *
 * The rule the planner enforces is the one that matters for reference data both
 * products resolve against: **an import may create rows and may fill a column
 * that is still `null`, but it never changes a value that is already stored.**
 * A dataset that disagrees with a stored value is *drift*, and any drift
 * refuses the whole import with a report. Changing a stored name or code is an
 * owner decision, not something a re-run does on the way past.
 */
import { createHash } from "node:crypto";
import {
  SOURCE_CODE,
  coordinateProblems,
  isCanonicalLocale,
  isSubdivisionCode,
  isTimeZone,
  type City,
  type Country,
  type District,
  type Governorate,
  type Region,
} from "./domain.js";

export const DATASET_FORMAT = "wasla.geography.dataset.v1";

export interface DatasetProvenance {
  /** Who published the data, e.g. `ISO 3166-2:SA` or `SPL National Address`. */
  source: string;
  /** The source's own edition or version identifier. */
  edition: string;
  source_url: string | null;
  /** Licence the data is used under; required for city and district data. */
  licence: string | null;
  /** The date the snapshot was taken (YYYY-MM-DD). */
  retrieved_on: string;
  /** Fictional data for tests. Recorded on the import and refused by the CLI. */
  test_only: boolean;
  /** What the snapshot deliberately does not contain. */
  scope: string;
}

export interface DatasetCountry {
  country_code: string;
  name_ar: string;
  name_en: string | null;
  default_currency: string;
  default_locale: string | null;
  default_timezone: string | null;
}

export interface DatasetRegion {
  code: string;
  name_ar: string;
  name_en: string | null;
}

/**
 * A governorate (محافظة). Optional layer (migration 0031): a dataset that omits
 * `governorates` says nothing about the tier, and its content hash is the same
 * as before the layer existed.
 */
export interface DatasetGovernorate {
  region_code: string;
  code: string;
  name_ar: string;
  name_en: string | null;
}

export interface DatasetCity {
  region_code: string;
  /** The governorate's code; only meaningful when the dataset carries governorates. */
  governorate_code?: string | null;
  city_code: string;
  name_ar: string;
  name_en: string | null;
  latitude: number;
  longitude: number;
  coordinate_source: string;
  /** Codes the source retired for this city. Append-only once stored. */
  legacy_codes: readonly string[];
}

export interface DatasetDistrict {
  city_code: string;
  code: string;
  name_ar: string;
  name_en: string | null;
  /** Optional reference point: all three or none. Absent means not supplied. */
  latitude?: number | null;
  longitude?: number | null;
  coordinate_source?: string | null;
}

export interface GeographyDataset {
  format: typeof DATASET_FORMAT;
  /** Stable identifier of the dataset line, e.g. `sa.regions`. */
  dataset: string;
  /** Version of this snapshot of the line. */
  version: string;
  provenance: DatasetProvenance;
  country: DatasetCountry;
  regions: readonly DatasetRegion[];
  /** Optional (migration 0031); omitted rather than empty when not carried. */
  governorates?: readonly DatasetGovernorate[];
  cities: readonly DatasetCity[];
  districts: readonly DatasetDistrict[];
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

const blank = (value: unknown): boolean => typeof value !== "string" || value.trim() === "";
const optionalBlank = (value: unknown): boolean =>
  value !== null && (typeof value !== "string" || value.trim() === "");

function isCalendarDate(value: unknown): boolean {
  if (typeof value !== "string" || !CALENDAR_DATE.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Every reason a dataset cannot be imported, before anything is compared with
 * storage. An empty list means the dataset is internally consistent.
 */
export function datasetProblems(dataset: GeographyDataset): string[] {
  const problems: string[] = [];
  const p = dataset.provenance;
  if (dataset.format !== DATASET_FORMAT) problems.push(`format must be ${DATASET_FORMAT}`);
  if (blank(dataset.dataset)) problems.push("dataset is required");
  if (blank(dataset.version)) problems.push("version is required");
  if (!p || typeof p !== "object") {
    problems.push("provenance is required");
    return problems;
  }
  if (blank(p.source)) problems.push("provenance.source is required");
  if (blank(p.edition)) problems.push("provenance.edition is required");
  if (!isCalendarDate(p.retrieved_on)) problems.push("provenance.retrieved_on must be a YYYY-MM-DD date");
  if (typeof p.test_only !== "boolean") problems.push("provenance.test_only must be a boolean");
  if (optionalBlank(p.licence)) problems.push("provenance.licence must be null or non-empty");
  if (optionalBlank(p.source_url)) problems.push("provenance.source_url must be null or non-empty");
  const cities = dataset.cities ?? [];
  const districts = dataset.districts ?? [];
  const governorates = dataset.governorates ?? [];
  if (dataset.governorates !== undefined && !Array.isArray(dataset.governorates)) {
    problems.push("governorates must be an array when present");
  }
  if (p.test_only !== true && (cities.length > 0 || districts.length > 0 || governorates.length > 0)) {
    // Region codes and names are a published standard; governorate, city and
    // district records, codes and coordinates are a licensed source's work product.
    if (blank(p.licence)) problems.push("governorate, city or district data needs provenance.licence (or test_only)");
    if (blank(p.source_url)) problems.push("governorate, city or district data needs provenance.source_url (or test_only)");
  }

  const c = dataset.country;
  const countryCode = c?.country_code ?? "";
  if (!/^[A-Z]{2}$/.test(countryCode)) problems.push("country.country_code must be ISO 3166-1 alpha-2");
  if (blank(c?.name_ar)) problems.push("country.name_ar is required");
  if (optionalBlank(c?.name_en)) problems.push("country.name_en must be null or non-empty");
  if (!/^[A-Z]{3}$/.test(c?.default_currency ?? "")) problems.push("country.default_currency must be ISO 4217");
  if (c?.default_locale != null && !isCanonicalLocale(c.default_locale)) {
    problems.push("country.default_locale must be a canonical BCP 47 tag");
  }
  if (c?.default_timezone != null && !isTimeZone(c.default_timezone)) {
    problems.push("country.default_timezone must be an IANA time zone");
  }

  const regionCodes = new Set<string>();
  if ((dataset.regions ?? []).length === 0) problems.push("dataset has no regions");
  for (const region of dataset.regions ?? []) {
    if (!isSubdivisionCode(countryCode, region.code)) {
      problems.push(`region ${region.code}: not an ISO 3166-2 code of ${countryCode}`);
    }
    if (regionCodes.has(region.code)) problems.push(`region ${region.code}: duplicate code`);
    regionCodes.add(region.code);
    if (blank(region.name_ar)) problems.push(`region ${region.code}: name_ar is required`);
    if (optionalBlank(region.name_en)) problems.push(`region ${region.code}: name_en must be null or non-empty`);
  }

  const governorateRegion = new Map<string, string>();
  for (const governorate of governorates) {
    const label = `governorate ${governorate.code}`;
    if (!SOURCE_CODE.test(governorate.code ?? "")) problems.push(`${label}: code is malformed`);
    if (governorateRegion.has(governorate.code)) problems.push(`${label}: duplicate code`);
    governorateRegion.set(governorate.code, governorate.region_code);
    if (!regionCodes.has(governorate.region_code)) {
      problems.push(`${label}: region ${governorate.region_code} is not in the dataset`);
    }
    if (blank(governorate.name_ar)) problems.push(`${label}: name_ar is required`);
    if (optionalBlank(governorate.name_en)) problems.push(`${label}: name_en must be null or non-empty`);
  }

  const cityCodes = new Set<string>();
  const legacyOwners = new Map<string, string>();
  for (const city of cities) {
    const label = `city ${city.city_code}`;
    if (!SOURCE_CODE.test(city.city_code ?? "")) problems.push(`${label}: city_code is malformed`);
    if (cityCodes.has(city.city_code)) problems.push(`${label}: duplicate city_code`);
    cityCodes.add(city.city_code);
    if (!regionCodes.has(city.region_code)) problems.push(`${label}: region ${city.region_code} is not in the dataset`);
    if (city.governorate_code != null) {
      const region = governorateRegion.get(city.governorate_code);
      if (region === undefined) {
        problems.push(`${label}: governorate ${city.governorate_code} is not in the dataset`);
      } else if (region !== city.region_code) {
        problems.push(`${label}: governorate ${city.governorate_code} is in region ${region}, not ${city.region_code}`);
      }
    }
    if (blank(city.name_ar)) problems.push(`${label}: name_ar is required`);
    if (optionalBlank(city.name_en)) problems.push(`${label}: name_en must be null or non-empty`);
    for (const problem of coordinateProblems(
      { latitude: city.latitude, longitude: city.longitude },
      city.coordinate_source,
    )) {
      problems.push(`${label}: ${problem}`);
    }
    const seen = new Set<string>();
    for (const legacy of city.legacy_codes ?? []) {
      if (!SOURCE_CODE.test(legacy)) problems.push(`${label}: legacy code ${legacy} is malformed`);
      if (legacy === city.city_code) problems.push(`${label}: legacy code repeats the current code`);
      if (seen.has(legacy)) problems.push(`${label}: legacy code ${legacy} listed twice`);
      seen.add(legacy);
      const owner = legacyOwners.get(legacy);
      if (owner !== undefined && owner !== city.city_code) {
        problems.push(`${label}: legacy code ${legacy} is also claimed by city ${owner}`);
      }
      legacyOwners.set(legacy, city.city_code);
    }
  }
  for (const [legacy, owner] of legacyOwners) {
    if (cityCodes.has(legacy)) problems.push(`city ${owner}: legacy code ${legacy} is another city's current code`);
  }

  const districtKeys = new Set<string>();
  for (const district of districts) {
    const label = `district ${district.city_code}/${district.code}`;
    if (!cityCodes.has(district.city_code)) problems.push(`${label}: city ${district.city_code} is not in the dataset`);
    if (!SOURCE_CODE.test(district.code ?? "")) problems.push(`${label}: code is malformed`);
    const key = `${district.city_code}\u0000${district.code}`;
    if (districtKeys.has(key)) problems.push(`${label}: duplicate code in the city`);
    districtKeys.add(key);
    if (blank(district.name_ar)) problems.push(`${label}: name_ar is required`);
    if (optionalBlank(district.name_en)) problems.push(`${label}: name_en must be null or non-empty`);
    const point = districtPoint(district);
    if (point === "partial") {
      problems.push(`${label}: latitude, longitude and coordinate_source come together or not at all`);
    } else if (point !== null) {
      for (const problem of coordinateProblems(point, point.coordinate_source)) problems.push(`${label}: ${problem}`);
    }
  }
  return problems;
}

/** A district's point as supplied: none, all three, or the malformed `partial`. */
export function districtPoint(
  district: DatasetDistrict,
): { latitude: number; longitude: number; coordinate_source: string } | null | "partial" {
  const values = [district.latitude, district.longitude, district.coordinate_source];
  const given = values.filter((value) => value !== undefined && value !== null).length;
  if (given === 0) return null;
  if (given !== 3) return "partial";
  return {
    latitude: district.latitude as number,
    longitude: district.longitude as number,
    coordinate_source: district.coordinate_source as string,
  };
}

/** JSON with object keys sorted at every depth, so equal data hashes equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error("non-finite number in dataset");
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function datasetSha256(dataset: GeographyDataset): string {
  return createHash("sha256").update(canonicalJson(dataset), "utf8").digest("hex");
}

/** One stored value the dataset disagrees with. Any drift refuses the import. */
export interface Drift {
  entity: "country" | "region" | "governorate" | "city" | "district";
  key: string;
  field: string;
  stored: unknown;
  incoming: unknown;
  reason: string;
}

/** A `null` column the dataset supplies. Filling is allowed; overwriting is not. */
export interface Fill {
  entity: "country" | "region" | "governorate" | "city" | "district";
  key: string;
  field: string;
  value: unknown;
}

/** What is stored now, as the planner needs to see it. */
export interface StoredGeography {
  country: Country | undefined;
  regions: readonly Region[];
  governorates: readonly Governorate[];
  cities: readonly City[];
  /** Districts of the stored cities, keyed by `city_id`. */
  districts: ReadonlyMap<string, readonly District[]>;
}

export interface ImportPlan {
  country: { create: DatasetCountry | null; fill: { name_en?: string; default_locale?: string; default_timezone?: string } };
  regions: { create: DatasetRegion[]; fill: { region: Region; name_en: string }[] };
  governorates: { create: DatasetGovernorate[]; fill: { governorate: Governorate; name_en: string }[] };
  cities: {
    create: DatasetCity[];
    fill: CityPlanFill[];
  };
  districts: {
    create: DatasetDistrict[];
    fill: { district: District; city_code: string; latitude: number; longitude: number; coordinate_source: string }[];
  };
  drift: Drift[];
  fills: Fill[];
  /** Stored rows the dataset does not mention. Reported, never deleted. */
  absent_from_source: { entity: "region" | "governorate" | "city" | "district"; key: string }[];
}

export interface CityPlanFill {
  city: City;
  name_en?: string;
  coordinate_source?: string;
  legacy_codes?: string[];
  /** The governorate's code; the service resolves it to an id. */
  governorate_code?: string;
}

/** Compares a valid dataset with what is stored. Pure: decides, writes nothing. */
export function planImport(dataset: GeographyDataset, stored: StoredGeography): ImportPlan {
  const plan: ImportPlan = {
    country: { create: null, fill: {} },
    regions: { create: [], fill: [] },
    governorates: { create: [], fill: [] },
    cities: { create: [], fill: [] },
    districts: { create: [], fill: [] },
    drift: [],
    fills: [],
    absent_from_source: [],
  };
  const drift = (d: Drift) => plan.drift.push(d);
  const c = dataset.country;
  const code = c.country_code;

  if (!stored.country) {
    plan.country.create = c;
  } else {
    const s = stored.country;
    if (s.name !== c.name_ar) {
      drift({ entity: "country", key: code, field: "name", stored: s.name, incoming: c.name_ar, reason: "name differs" });
    }
    if (s.default_currency !== c.default_currency) {
      drift({
        entity: "country",
        key: code,
        field: "default_currency",
        stored: s.default_currency,
        incoming: c.default_currency,
        reason: "currency differs",
      });
    }
    for (const field of ["name_en", "default_locale", "default_timezone"] as const) {
      const incoming = c[field];
      if (incoming === null) continue;
      if (s[field] === null) {
        plan.country.fill[field] = incoming;
        plan.fills.push({ entity: "country", key: code, field, value: incoming });
      } else if (s[field] !== incoming) {
        drift({ entity: "country", key: code, field, stored: s[field], incoming, reason: `${field} differs` });
      }
    }
  }

  const regionsByCode = new Map(stored.regions.map((region) => [region.code, region]));
  for (const region of dataset.regions) {
    const s = regionsByCode.get(region.code);
    if (!s) {
      plan.regions.create.push(region);
      continue;
    }
    if (s.name !== region.name_ar) {
      drift({ entity: "region", key: region.code, field: "name", stored: s.name, incoming: region.name_ar, reason: "name differs" });
    }
    if (region.name_en !== null) {
      if (s.name_en === null) {
        plan.regions.fill.push({ region: s, name_en: region.name_en });
        plan.fills.push({ entity: "region", key: region.code, field: "name_en", value: region.name_en });
      } else if (s.name_en !== region.name_en) {
        drift({ entity: "region", key: region.code, field: "name_en", stored: s.name_en, incoming: region.name_en, reason: "name_en differs" });
      }
    }
  }
  const incomingRegions = new Set(dataset.regions.map((region) => region.code));
  for (const region of stored.regions) {
    if (!incomingRegions.has(region.code)) plan.absent_from_source.push({ entity: "region", key: region.code });
  }

  const regionById = new Map(stored.regions.map((region) => [region.region_id, region]));
  const incomingGovernorates = dataset.governorates ?? [];
  const governoratesByCode = new Map(stored.governorates.map((g) => [g.code, g]));
  const governorateById = new Map(stored.governorates.map((g) => [g.governorate_id, g]));
  for (const governorate of incomingGovernorates) {
    const key = governorate.code;
    const s = governoratesByCode.get(key);
    if (!s) {
      plan.governorates.create.push(governorate);
      continue;
    }
    const regionCode = regionById.get(s.region_id)?.code;
    if (regionCode !== governorate.region_code) {
      drift({ entity: "governorate", key, field: "region_code", stored: regionCode, incoming: governorate.region_code, reason: "governorate moved region" });
    }
    if (s.name !== governorate.name_ar) {
      drift({ entity: "governorate", key, field: "name", stored: s.name, incoming: governorate.name_ar, reason: "name differs" });
    }
    if (governorate.name_en !== null) {
      if (s.name_en === null) {
        plan.governorates.fill.push({ governorate: s, name_en: governorate.name_en });
        plan.fills.push({ entity: "governorate", key, field: "name_en", value: governorate.name_en });
      } else if (s.name_en !== governorate.name_en) {
        drift({ entity: "governorate", key, field: "name_en", stored: s.name_en, incoming: governorate.name_en, reason: "name_en differs" });
      }
    }
  }
  // As for cities: a dataset without the layer says nothing about it.
  const incomingGovernorateCodes = new Set(incomingGovernorates.map((g) => g.code));
  for (const governorate of incomingGovernorates.length > 0 ? stored.governorates : []) {
    if (!incomingGovernorateCodes.has(governorate.code)) {
      plan.absent_from_source.push({ entity: "governorate", key: governorate.code });
    }
  }
  const carriesGovernorates = incomingGovernorates.length > 0;

  const citiesByCode = new Map<string, City>();
  const legacyHolder = new Map<string, City>();
  for (const city of stored.cities) {
    if (city.city_code !== null) citiesByCode.set(city.city_code, city);
    for (const legacy of city.legacy_codes) legacyHolder.set(legacy, city);
  }
  const incomingCities = new Map(dataset.cities.map((city) => [city.city_code, city]));
  for (const city of dataset.cities) {
    const key = city.city_code;
    const holder = legacyHolder.get(key);
    if (holder) {
      drift({
        entity: "city",
        key,
        field: "city_code",
        stored: { legacy_of: holder.city_code, city_id: holder.city_id },
        incoming: key,
        reason: "code is already a retired (legacy) code of a stored city; legacy codes are never reused",
      });
      continue;
    }
    for (const legacy of city.legacy_codes) {
      const owner = citiesByCode.get(legacy);
      if (owner) {
        drift({
          entity: "city",
          key,
          field: "legacy_codes",
          stored: { city_code: legacy, city_id: owner.city_id },
          incoming: legacy,
          reason: "recode: the source retired a code a stored city still carries; relinking is an owner decision",
        });
      }
    }
    const s = citiesByCode.get(key);
    if (!s) {
      const twin = stored.cities.find(
        (row) =>
          row.city_code === null &&
          row.name === city.name_ar &&
          regionById.get(row.region_id)?.code === city.region_code,
      );
      if (twin) {
        drift({
          entity: "city",
          key,
          field: "city_code",
          stored: { city_id: twin.city_id, city_code: null },
          incoming: key,
          reason: "a hand-entered city has the same name in the same region; linking it to the source code is an owner decision",
        });
        continue;
      }
      plan.cities.create.push(city);
      continue;
    }
    const regionCode = regionById.get(s.region_id)?.code;
    if (regionCode !== city.region_code) {
      drift({ entity: "city", key, field: "region_code", stored: regionCode, incoming: city.region_code, reason: "city moved region" });
    }
    if (s.name !== city.name_ar) {
      drift({ entity: "city", key, field: "name", stored: s.name, incoming: city.name_ar, reason: "name differs" });
    }
    if (s.latitude !== city.latitude || s.longitude !== city.longitude) {
      drift({
        entity: "city",
        key,
        field: "coordinates",
        stored: { latitude: s.latitude, longitude: s.longitude },
        incoming: { latitude: city.latitude, longitude: city.longitude },
        reason: "coordinates differ",
      });
    }
    const fill: CityPlanFill = { city: s };
    if (carriesGovernorates) {
      const storedGovernorate = s.governorate_id === null ? null : (governorateById.get(s.governorate_id)?.code ?? s.governorate_id);
      const incomingGovernorate = city.governorate_code ?? null;
      if (storedGovernorate === null) {
        if (incomingGovernorate !== null) fill.governorate_code = incomingGovernorate;
      } else if (storedGovernorate !== incomingGovernorate) {
        drift({
          entity: "city",
          key,
          field: "governorate_code",
          stored: storedGovernorate,
          incoming: incomingGovernorate,
          reason: incomingGovernorate === null
            ? "the source no longer places this city in a governorate"
            : "city moved governorate",
        });
      }
    }
    if (city.name_en !== null) {
      if (s.name_en === null) {
        fill.name_en = city.name_en;
      } else if (s.name_en !== city.name_en) {
        drift({ entity: "city", key, field: "name_en", stored: s.name_en, incoming: city.name_en, reason: "name_en differs" });
      }
    }
    if (s.coordinate_source === null) {
      fill.coordinate_source = city.coordinate_source;
    } else if (s.coordinate_source !== city.coordinate_source) {
      drift({
        entity: "city",
        key,
        field: "coordinate_source",
        stored: s.coordinate_source,
        incoming: city.coordinate_source,
        reason: "coordinate_source differs",
      });
    }
    const dropped = s.legacy_codes.filter((legacy) => !city.legacy_codes.includes(legacy));
    if (dropped.length > 0) {
      drift({
        entity: "city",
        key,
        field: "legacy_codes",
        stored: s.legacy_codes,
        incoming: city.legacy_codes,
        reason: "the source no longer lists a stored legacy code; legacy codes are append-only",
      });
    }
    const added = city.legacy_codes.filter((legacy) => !s.legacy_codes.includes(legacy));
    if (added.length > 0) fill.legacy_codes = added;
    if (
      fill.name_en !== undefined ||
      fill.coordinate_source !== undefined ||
      fill.legacy_codes !== undefined ||
      fill.governorate_code !== undefined
    ) {
      plan.cities.fill.push(fill);
      for (const field of ["name_en", "coordinate_source", "legacy_codes", "governorate_code"] as const) {
        if (fill[field] !== undefined) plan.fills.push({ entity: "city", key, field, value: fill[field] });
      }
    }
  }
  // A regions-only dataset says nothing about cities, so absence is only
  // reported by a dataset that carries the layer at all.
  for (const city of dataset.cities.length > 0 ? stored.cities : []) {
    if (city.city_code !== null && !incomingCities.has(city.city_code)) {
      plan.absent_from_source.push({ entity: "city", key: city.city_code });
    }
  }

  for (const district of dataset.districts) {
    const city = citiesByCode.get(district.city_code);
    const existing = city ? (stored.districts.get(city.city_id) ?? []).find((row) => row.code === district.code) : undefined;
    const key = `${district.city_code}/${district.code}`;
    if (!existing) {
      plan.districts.create.push(district);
      continue;
    }
    if (existing.name !== district.name_ar) {
      drift({ entity: "district", key, field: "name", stored: existing.name, incoming: district.name_ar, reason: "name differs" });
    }
    if (district.name_en !== null && existing.name_en !== district.name_en) {
      // District rows are only ever written whole by an import, so a stored
      // `null` English name next to an incoming one is drift too.
      drift({ entity: "district", key, field: "name_en", stored: existing.name_en, incoming: district.name_en, reason: "name_en differs" });
    }
    // A point is optional: absent means "not supplied" and changes nothing; a
    // stored point may be filled once (districts imported before 0031 have
    // none) and is never moved.
    const point = districtPoint(district);
    if (point !== null && point !== "partial") {
      if (existing.latitude === null) {
        plan.districts.fill.push({ district: existing, city_code: district.city_code, ...point });
        plan.fills.push({ entity: "district", key, field: "coordinates", value: point });
      } else if (
        existing.latitude !== point.latitude ||
        existing.longitude !== point.longitude ||
        existing.coordinate_source !== point.coordinate_source
      ) {
        drift({
          entity: "district",
          key,
          field: "coordinates",
          stored: { latitude: existing.latitude, longitude: existing.longitude, coordinate_source: existing.coordinate_source },
          incoming: point,
          reason: "coordinates differ",
        });
      }
    }
  }
  const incomingDistricts = new Set(dataset.districts.map((d) => `${d.city_code}/${d.code}`));
  for (const city of dataset.districts.length > 0 ? stored.cities : []) {
    for (const district of stored.districts.get(city.city_id) ?? []) {
      const key = `${city.city_code ?? city.city_id}/${district.code}`;
      if (!incomingDistricts.has(key)) plan.absent_from_source.push({ entity: "district", key });
    }
  }
  return plan;
}

/** True when applying the plan would write no reference row. */
export function planIsEmpty(plan: ImportPlan): boolean {
  return (
    plan.country.create === null &&
    plan.fills.length === 0 &&
    plan.regions.create.length === 0 &&
    plan.governorates.create.length === 0 &&
    plan.cities.create.length === 0 &&
    plan.districts.create.length === 0
  );
}
