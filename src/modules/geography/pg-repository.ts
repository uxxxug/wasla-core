import { runner, type Queryable } from "../../platform/persistence/postgres.js";
import { NO_SCOPE, type TransactionScope } from "../../platform/persistence/transaction.js";
import type {
  City,
  Country,
  District,
  GeoStatus,
  GeographyImport,
  Governorate,
  ImportOutcome,
  Region,
  ServiceArea,
} from "./domain.js";
import type { CityFill, CountryFill, DistrictPoint, GeographyRepository } from "./repository.js";

/**
 * `country_code` and `default_currency` are fixed-width `char` columns, so
 * Postgres pads them. Trimming on read is what keeps a value read back equal
 * to the value written.
 */
const trim = (value: string) => value.trim();

interface CountryRow {
  country_code: string;
  name: string;
  name_en: string | null;
  default_currency: string;
  default_locale: string | null;
  default_timezone: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}
interface RegionRow {
  region_id: string;
  country_code: string;
  code: string;
  name: string;
  name_en: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}
interface CityRow {
  city_id: string;
  region_id: string;
  governorate_id: string | null;
  country_code: string;
  name: string;
  name_en: string | null;
  city_code: string | null;
  legacy_codes: string[];
  latitude: number;
  longitude: number;
  coordinate_source: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}
interface DistrictRow {
  district_id: string;
  city_id: string;
  country_code: string;
  code: string;
  name: string;
  name_en: string | null;
  latitude: number | null;
  longitude: number | null;
  coordinate_source: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}
interface GovernorateRow {
  governorate_id: string;
  region_id: string;
  country_code: string;
  code: string;
  name: string;
  name_en: string | null;
  status: GeoStatus;
  source_import_id: string | null;
}
interface ImportRow {
  import_id: string;
  dataset: string;
  dataset_version: string;
  source: string;
  source_edition: string;
  source_url: string | null;
  licence: string | null;
  retrieved_on: string;
  content_sha256: string;
  test_only: boolean;
  outcome: ImportOutcome;
  report: Record<string, unknown>;
  correlation_id: string;
  imported_at: Date;
}
interface ServiceAreaRow {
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

const toCountry = (row: CountryRow): Country => ({
  country_code: trim(row.country_code),
  name: row.name,
  name_en: row.name_en,
  default_currency: trim(row.default_currency),
  default_locale: row.default_locale,
  default_timezone: row.default_timezone,
  status: row.status,
  source_import_id: row.source_import_id,
});

const toRegion = (row: RegionRow): Region => ({
  region_id: row.region_id,
  country_code: trim(row.country_code),
  code: row.code,
  name: row.name,
  name_en: row.name_en,
  status: row.status,
  source_import_id: row.source_import_id,
});

const toCity = (row: CityRow): City => ({
  city_id: row.city_id,
  region_id: row.region_id,
  governorate_id: row.governorate_id,
  country_code: trim(row.country_code),
  name: row.name,
  name_en: row.name_en,
  city_code: row.city_code,
  legacy_codes: row.legacy_codes,
  latitude: Number(row.latitude),
  longitude: Number(row.longitude),
  coordinate_source: row.coordinate_source,
  status: row.status,
  source_import_id: row.source_import_id,
});

const toDistrict = (row: DistrictRow): District => ({
  district_id: row.district_id,
  city_id: row.city_id,
  country_code: trim(row.country_code),
  code: row.code,
  name: row.name,
  name_en: row.name_en,
  latitude: row.latitude === null ? null : Number(row.latitude),
  longitude: row.longitude === null ? null : Number(row.longitude),
  coordinate_source: row.coordinate_source,
  status: row.status,
  source_import_id: row.source_import_id,
});

const toGovernorate = (row: GovernorateRow): Governorate => ({
  governorate_id: row.governorate_id,
  region_id: row.region_id,
  country_code: trim(row.country_code),
  code: row.code,
  name: row.name,
  name_en: row.name_en,
  status: row.status,
  source_import_id: row.source_import_id,
});

const toImport = (row: ImportRow): GeographyImport => ({
  import_id: row.import_id,
  dataset: row.dataset,
  dataset_version: row.dataset_version,
  source: row.source,
  source_edition: row.source_edition,
  source_url: row.source_url,
  licence: row.licence,
  retrieved_on: row.retrieved_on,
  content_sha256: row.content_sha256,
  test_only: row.test_only,
  outcome: row.outcome,
  report: row.report,
  correlation_id: row.correlation_id,
  imported_at: row.imported_at.toISOString(),
});

const toServiceArea = (row: ServiceAreaRow): ServiceArea => ({
  service_area_id: row.service_area_id,
  city_id: row.city_id,
  country_code: trim(row.country_code),
  name: row.name,
  name_en: row.name_en,
  centre_latitude: Number(row.centre_latitude),
  centre_longitude: Number(row.centre_longitude),
  radius_metres: Number(row.radius_metres),
  status: row.status,
});

const COUNTRY = `country_code, name, default_currency, status, name_en, default_locale,
  default_timezone, source_import_id`;
const REGION = `region_id, country_code, code, name, status, name_en, source_import_id`;
const CITY = `city_id, region_id, country_code, name, latitude, longitude, status, name_en,
  city_code, legacy_codes, coordinate_source, source_import_id, governorate_id`;
const AREA = `service_area_id, city_id, country_code, name, centre_latitude,
  centre_longitude, radius_metres, status, name_en`;
const DISTRICT = `district_id, city_id, country_code, code, name, name_en, status, source_import_id,
  latitude, longitude, coordinate_source`;
const GOVERNORATE = `governorate_id, region_id, country_code, code, name, name_en, status, source_import_id`;
const IMPORT = `import_id, dataset, dataset_version, source, source_edition, source_url, licence,
  retrieved_on, content_sha256, test_only, outcome, report, correlation_id, imported_at`;

const countryValues = (c: Country) => [
  c.country_code, c.name, c.default_currency, c.status, c.name_en, c.default_locale,
  c.default_timezone, c.source_import_id,
];

/** Postgres adapter for the geography reference ports. */
export class PgGeographyRepository implements GeographyRepository {
  constructor(private readonly pool: Queryable) {}

  async upsertCountry(country: Country, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into country (${COUNTRY}) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (country_code) do update
         set name = excluded.name,
             default_currency = excluded.default_currency,
             status = excluded.status`,
      countryValues(country),
    );
  }

  async insertCountry(country: Country, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into country (${COUNTRY}) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      countryValues(country),
    );
  }

  async fillCountry(
    countryCode: string,
    fill: CountryFill,
    importId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    const fields = (Object.keys(fill) as (keyof CountryFill)[]).filter((f) =>
      ["name_en", "default_locale", "default_timezone"].includes(f),
    );
    if (fields.length === 0) return false;
    const sets = fields.map((field, i) => `${field} = $${i + 3}`).join(", ");
    const guards = fields.map((field) => `${field} is null`).join(" and ");
    const result = await runner(this.pool, scope).query(
      `update country set ${sets}, source_import_id = $2 where country_code = $1 and ${guards}`,
      [countryCode, importId, ...fields.map((field) => fill[field])],
    );
    return result.rowCount === 1;
  }

  async fillRegion(
    regionId: string,
    nameEn: string,
    importId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    const result = await runner(this.pool, scope).query(
      `update region set name_en = $2, source_import_id = $3
        where region_id = $1 and name_en is null`,
      [regionId, nameEn, importId],
    );
    return result.rowCount === 1;
  }

  async fillCity(
    cityId: string,
    fill: CityFill,
    importId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    // Each fill is guarded on the column still being null; legacy codes are
    // appended in order, skipping any already recorded (append-only policy).
    const result = await runner(this.pool, scope).query(
      `update city set
         name_en = coalesce($2, name_en),
         coordinate_source = coalesce($3, coordinate_source),
         legacy_codes = legacy_codes || array(
           select code from unnest($4::text[]) with ordinality as t(code, n)
            where not code = any(legacy_codes) order by n),
         governorate_id = coalesce($6::uuid, governorate_id),
         source_import_id = $5
       where city_id = $1
         and ($2::text is null or name_en is null)
         and ($3::text is null or coordinate_source is null)
         and ($6::uuid is null or governorate_id is null)`,
      [
        cityId,
        fill.name_en ?? null,
        fill.coordinate_source ?? null,
        fill.legacy_codes ?? [],
        importId,
        fill.governorate_id ?? null,
      ],
    );
    return result.rowCount === 1;
  }

  async listCountryCities(countryCode: string): Promise<readonly City[]> {
    const result = await this.pool.query<CityRow>(
      `select ${CITY} from city where country_code = $1 order by name collate "C", city_id`,
      [countryCode],
    );
    return result.rows.map(toCity);
  }

  async insertDistrict(district: District, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into district (${DISTRICT}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        district.district_id,
        district.city_id,
        district.country_code,
        district.code,
        district.name,
        district.name_en,
        district.status,
        district.source_import_id,
        district.latitude,
        district.longitude,
        district.coordinate_source,
      ],
    );
  }

  async fillDistrict(
    districtId: string,
    point: DistrictPoint,
    importId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    const result = await runner(this.pool, scope).query(
      `update district set latitude = $2, longitude = $3, coordinate_source = $4, source_import_id = $5
        where district_id = $1 and latitude is null`,
      [districtId, point.latitude, point.longitude, point.coordinate_source, importId],
    );
    return result.rowCount === 1;
  }

  async insertGovernorate(governorate: Governorate, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into governorate (${GOVERNORATE}) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        governorate.governorate_id,
        governorate.region_id,
        governorate.country_code,
        governorate.code,
        governorate.name,
        governorate.name_en,
        governorate.status,
        governorate.source_import_id,
      ],
    );
  }

  async fillGovernorate(
    governorateId: string,
    nameEn: string,
    importId: string,
    scope: TransactionScope = NO_SCOPE,
  ): Promise<boolean> {
    const result = await runner(this.pool, scope).query(
      `update governorate set name_en = $2, source_import_id = $3
        where governorate_id = $1 and name_en is null`,
      [governorateId, nameEn, importId],
    );
    return result.rowCount === 1;
  }

  async listGovernorates(countryCode: string): Promise<readonly Governorate[]> {
    const result = await this.pool.query<GovernorateRow>(
      `select ${GOVERNORATE} from governorate where country_code = $1 order by code collate "C"`,
      [countryCode],
    );
    return result.rows.map(toGovernorate);
  }

  async listDistricts(cityId: string): Promise<readonly District[]> {
    const result = await this.pool.query<DistrictRow>(
      `select ${DISTRICT} from district where city_id = $1 order by code collate "C"`,
      [cityId],
    );
    return result.rows.map(toDistrict);
  }

  async insertImport(record: GeographyImport, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into geography_import (${IMPORT})
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14)`,
      [
        record.import_id,
        record.dataset,
        record.dataset_version,
        record.source,
        record.source_edition,
        record.source_url,
        record.licence,
        record.retrieved_on,
        record.content_sha256,
        record.test_only,
        record.outcome,
        JSON.stringify(record.report),
        record.correlation_id,
        record.imported_at,
      ],
    );
  }

  async getImport(importId: string): Promise<GeographyImport | undefined> {
    const result = await this.pool.query<ImportRow>(
      `select ${IMPORT} from geography_import where import_id = $1`,
      [importId],
    );
    const row = result.rows[0];
    return row ? toImport(row) : undefined;
  }

  async listImports(dataset?: string): Promise<readonly GeographyImport[]> {
    const result =
      dataset === undefined
        ? await this.pool.query<ImportRow>(
            `select ${IMPORT} from geography_import order by imported_at desc, import_id`,
          )
        : await this.pool.query<ImportRow>(
            `select ${IMPORT} from geography_import where dataset = $1
              order by imported_at desc, import_id`,
            [dataset],
          );
    return result.rows.map(toImport);
  }

  async getCountry(countryCode: string): Promise<Country | undefined> {
    const result = await this.pool.query<CountryRow>(
      `select ${COUNTRY} from country where country_code = $1`,
      [countryCode],
    );
    const row = result.rows[0];
    return row ? toCountry(row) : undefined;
  }

  async listCountries(): Promise<readonly Country[]> {
    const result = await this.pool.query<CountryRow>(
      `select ${COUNTRY} from country order by country_code collate "C"`,
    );
    return result.rows.map(toCountry);
  }

  async insertRegion(region: Region, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into region (${REGION}) values ($1,$2,$3,$4,$5,$6,$7)`,
      [
        region.region_id,
        region.country_code,
        region.code,
        region.name,
        region.status,
        region.name_en,
        region.source_import_id,
      ],
    );
  }

  async getRegion(regionId: string): Promise<Region | undefined> {
    const result = await this.pool.query<RegionRow>(
      `select ${REGION} from region where region_id = $1`,
      [regionId],
    );
    const row = result.rows[0];
    return row ? toRegion(row) : undefined;
  }

  async findRegion(countryCode: string, code: string): Promise<Region | undefined> {
    const result = await this.pool.query<RegionRow>(
      `select ${REGION} from region where country_code = $1 and code = $2`,
      [countryCode, code],
    );
    const row = result.rows[0];
    return row ? toRegion(row) : undefined;
  }

  async listRegions(countryCode: string): Promise<readonly Region[]> {
    const result = await this.pool.query<RegionRow>(
      `select ${REGION} from region where country_code = $1 order by code collate "C"`,
      [countryCode],
    );
    return result.rows.map(toRegion);
  }

  async insertCity(city: City, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into city (${CITY}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        city.city_id,
        city.region_id,
        city.country_code,
        city.name,
        city.latitude,
        city.longitude,
        city.status,
        city.name_en,
        city.city_code,
        [...city.legacy_codes],
        city.coordinate_source,
        city.source_import_id,
        city.governorate_id,
      ],
    );
  }

  async getCity(cityId: string): Promise<City | undefined> {
    const result = await this.pool.query<CityRow>(`select ${CITY} from city where city_id = $1`, [
      cityId,
    ]);
    const row = result.rows[0];
    return row ? toCity(row) : undefined;
  }

  async listCities(regionId: string): Promise<readonly City[]> {
    const result = await this.pool.query<CityRow>(
      `select ${CITY} from city where region_id = $1 order by name collate "C", city_id`,
      [regionId],
    );
    return result.rows.map(toCity);
  }

  async insertServiceArea(area: ServiceArea, scope: TransactionScope = NO_SCOPE): Promise<void> {
    await runner(this.pool, scope).query(
      `insert into service_area (${AREA}) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        area.service_area_id,
        area.city_id,
        area.country_code,
        area.name,
        area.centre_latitude,
        area.centre_longitude,
        area.radius_metres,
        area.status,
        area.name_en,
      ],
    );
  }

  async getServiceArea(serviceAreaId: string): Promise<ServiceArea | undefined> {
    const result = await this.pool.query<ServiceAreaRow>(
      `select ${AREA} from service_area where service_area_id = $1`,
      [serviceAreaId],
    );
    const row = result.rows[0];
    return row ? toServiceArea(row) : undefined;
  }

  async listServiceAreas(countryCode?: string): Promise<readonly ServiceArea[]> {
    const result =
      countryCode === undefined
        ? await this.pool.query<ServiceAreaRow>(
            `select ${AREA} from service_area order by name collate "C", service_area_id`,
          )
        : await this.pool.query<ServiceAreaRow>(
            `select ${AREA} from service_area where country_code = $1 order by name collate "C", service_area_id`,
            [countryCode],
          );
    return result.rows.map(toServiceArea);
  }
}
