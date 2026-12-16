/**
 * Geography reference data (CORE-owned, ADR 0002).
 *
 * CORE owns the shared *reference* geography only: countries, regions, cities
 * and named service areas that both products resolve against. CORE does not
 * own live positions, routes, tracking, ETAs, dispatch zones or any moving
 * object — those belong to MOVE. Nothing here knows a driver or a job exists.
 */
export type GeoStatus = "active" | "inactive";

/**
 * Names are bilingual. `name` is the official name in the country's own
 * language (Arabic for SA) and is what v1 has always returned; `name_en` is the
 * English name, `null` where no source has supplied one yet. Neither is ever
 * derived from the other.
 */
export interface Country {
  country_code: string; // ISO 3166-1 alpha-2
  name: string;
  name_en: string | null;
  default_currency: string; // ISO 4217
  /** BCP 47 tag, e.g. `ar-SA`; `null` until a source states it. */
  default_locale: string | null;
  /** IANA time zone, e.g. `Asia/Riyadh`; `null` until a source states it. */
  default_timezone: string | null;
  status: GeoStatus;
  /** The `geography_import` that created or last filled this row. */
  source_import_id: string | null;
}

export interface Region {
  region_id: string;
  country_code: string;
  code: string; // stable, unique within the country
  name: string;
  name_en: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}

/**
 * A governorate (محافظة) of a region: Saudi Arabia's second administrative
 * tier (migration 0031). Keyed by the licensed source's code inside the
 * country; CORE ships none.
 */
export interface Governorate {
  governorate_id: string;
  region_id: string;
  country_code: string;
  code: string;
  name: string;
  name_en: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}

export interface City {
  city_id: string;
  region_id: string;
  /** The governorate this city lies in; `null` until a source says (0031). */
  governorate_id: string | null;
  country_code: string;
  name: string;
  name_en: string | null;
  /** The licensed source's code; unique inside the country; `null` if hand-entered. */
  city_code: string | null;
  /** Codes the source retired for this city. Append-only (docs/geography-registry.md). */
  legacy_codes: readonly string[];
  latitude: number;
  longitude: number;
  /** Where the coordinates came from; `null` means not recorded. */
  coordinate_source: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}

/** A district (حي) of a city, keyed by the source's code inside that city. */
export interface District {
  district_id: string;
  city_id: string;
  country_code: string;
  code: string;
  name: string;
  name_en: string | null;
  /** The district's reference point, all three or none (migration 0031). */
  latitude: number | null;
  longitude: number | null;
  coordinate_source: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}

export type ImportOutcome = "applied" | "unchanged" | "refused";

/** One import attempt, refused ones included. Written once, never updated. */
export interface GeographyImport {
  import_id: string;
  dataset: string;
  dataset_version: string;
  source: string;
  source_edition: string;
  source_url: string | null;
  licence: string | null;
  /** The date the snapshot was taken from the source (YYYY-MM-DD). */
  retrieved_on: string;
  /** sha256 of the canonical dataset JSON. */
  content_sha256: string;
  test_only: boolean;
  outcome: ImportOutcome;
  report: Record<string, unknown>;
  correlation_id: string;
  imported_at: string;
}

/**
 * A named operating area, modelled as a centre and a radius. Deliberately the
 * simplest shape that answers "is this point serviceable?" — polygons are only
 * introduced when a real requirement needs them.
 */
export interface ServiceArea {
  service_area_id: string;
  city_id: string;
  country_code: string;
  name: string;
  name_en: string | null;
  centre_latitude: number;
  centre_longitude: number;
  radius_metres: number;
  status: GeoStatus;
}

export interface Point {
  latitude: number;
  longitude: number;
}

export function assertCountryCode(value: string): string {
  const code = value.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new Error("country_code must be ISO 3166-1 alpha-2");
  return code;
}

export function assertPoint(point: Point): Point {
  if (!Number.isFinite(point.latitude) || point.latitude < -90 || point.latitude > 90) {
    throw new Error("latitude must be between -90 and 90");
  }
  if (!Number.isFinite(point.longitude) || point.longitude < -180 || point.longitude > 180) {
    throw new Error("longitude must be between -180 and 180");
  }
  return point;
}

/** Shared by the code columns: `city_code`, legacy codes, governorate and district codes. */
export const SOURCE_CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** ISO 3166-2 subdivision code whose prefix is its own country, e.g. `SA-01`, `EG-C`. */
export function isSubdivisionCode(countryCode: string, code: string): boolean {
  return new RegExp(`^${countryCode}-[A-Z0-9]{1,3}$`).test(code);
}

/** A BCP 47 tag the runtime accepts and that is already in canonical form. */
export function isCanonicalLocale(tag: string): boolean {
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(tag)) return false;
  try {
    return Intl.getCanonicalLocales(tag)[0] === tag;
  } catch {
    return false;
  }
}

/** An IANA zone the runtime knows (e.g. `Asia/Riyadh`), not a fixed offset. */
export function isTimeZone(zone: string): boolean {
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Coordinates an importer will store. Stricter than `assertPoint`: the exact
 * origin (0,0) is refused because it is what a missing value becomes after a
 * careless conversion, and a source must be named for every point.
 */
export function coordinateProblems(point: Point, source: string | null | undefined): string[] {
  const problems: string[] = [];
  try {
    assertPoint(point);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "invalid coordinates");
  }
  if (point.latitude === 0 && point.longitude === 0) {
    problems.push("coordinates (0, 0) are a missing value, not a place");
  }
  if (typeof source !== "string" || source.trim() === "") {
    problems.push("coordinate_source is required for imported coordinates");
  }
  return problems;
}

const EARTH_RADIUS_METRES = 6_371_000;

/** Great-circle distance in metres. Pure, deterministic, dependency-free. */
export function distanceMetres(from: Point, to: Point): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const deltaLatitude = toRadians(to.latitude - from.latitude);
  const deltaLongitude = toRadians(to.longitude - from.longitude);
  const a =
    Math.sin(deltaLatitude / 2) ** 2 +
    Math.cos(toRadians(from.latitude)) * Math.cos(toRadians(to.latitude)) * Math.sin(deltaLongitude / 2) ** 2;
  return Math.round(2 * EARTH_RADIUS_METRES * Math.asin(Math.min(1, Math.sqrt(a))));
}

export function covers(area: ServiceArea, point: Point): boolean {
  if (area.status !== "active") return false;
  return (
    distanceMetres({ latitude: area.centre_latitude, longitude: area.centre_longitude }, point) <= area.radius_metres
  );
}
