import type { ReferenceKeys } from "../../platform/persistence/reference-keys.js";
import {
  journalMapWrite,
  type TransactionScope,
} from "../../platform/persistence/transaction.js";
import type { City, Country, District, GeographyImport, Governorate, Region, ServiceArea } from "./domain.js";
import { putRow } from "../../platform/persistence/row-rules.js";
import { orderedBy } from "../../platform/persistence/list-order.js";

/** Fields an import may fill where the stored value is `null`; nothing else. */
export interface CountryFill {
  name_en?: string;
  default_locale?: string;
  default_timezone?: string;
}
export interface CityFill {
  name_en?: string;
  coordinate_source?: string;
  /** Appended to `legacy_codes`; codes already present are left alone. */
  legacy_codes?: readonly string[];
  /** Set only where `governorate_id` is still `null` (migration 0031). */
  governorate_id?: string;
}

/** A district's reference point; written only where none is stored. */
export interface DistrictPoint {
  latitude: number;
  longitude: number;
  coordinate_source: string;
}

export interface GeographyRepository {
  upsertCountry(country: Country, scope: TransactionScope): Promise<void>;
  /** Strict insert: an existing code is a `country_pkey` violation, never an overwrite. */
  insertCountry(country: Country, scope: TransactionScope): Promise<void>;
  /**
   * Compare-and-set: writes each named field only if it is still `null`, and
   * answers `false` (writing nothing) if any of them is not — so a concurrent
   * writer is detected instead of overwritten.
   */
  fillCountry(countryCode: string, fill: CountryFill, importId: string, scope: TransactionScope): Promise<boolean>;
  fillRegion(regionId: string, nameEn: string, importId: string, scope: TransactionScope): Promise<boolean>;
  fillCity(cityId: string, fill: CityFill, importId: string, scope: TransactionScope): Promise<boolean>;
  listCountryCities(countryCode: string): Promise<readonly City[]>;
  insertDistrict(district: District, scope: TransactionScope): Promise<void>;
  /** Compare-and-set on `latitude IS NULL`; `false` when a point is already stored. */
  fillDistrict(districtId: string, point: DistrictPoint, importId: string, scope: TransactionScope): Promise<boolean>;
  /** Strict insert; `governorate_country_code_code_key` refuses a second row for a code. */
  insertGovernorate(governorate: Governorate, scope: TransactionScope): Promise<void>;
  fillGovernorate(governorateId: string, nameEn: string, importId: string, scope: TransactionScope): Promise<boolean>;
  /** By code, unique inside the country. */
  listGovernorates(countryCode: string): Promise<readonly Governorate[]>;
  listDistricts(cityId: string): Promise<readonly District[]>;
  insertImport(record: GeographyImport, scope: TransactionScope): Promise<void>;
  getImport(importId: string): Promise<GeographyImport | undefined>;
  /** Newest first, then by id. */
  listImports(dataset?: string): Promise<readonly GeographyImport[]>;
  getCountry(countryCode: string): Promise<Country | undefined>;
  listCountries(): Promise<readonly Country[]>;
  insertRegion(region: Region, scope: TransactionScope): Promise<void>;
  getRegion(regionId: string): Promise<Region | undefined>;
  findRegion(countryCode: string, code: string): Promise<Region | undefined>;
  listRegions(countryCode: string): Promise<readonly Region[]>;
  insertCity(city: City, scope: TransactionScope): Promise<void>;
  getCity(cityId: string): Promise<City | undefined>;
  listCities(regionId: string): Promise<readonly City[]>;
  insertServiceArea(area: ServiceArea, scope: TransactionScope): Promise<void>;
  getServiceArea(serviceAreaId: string): Promise<ServiceArea | undefined>;
  listServiceAreas(countryCode?: string): Promise<readonly ServiceArea[]>;
}

export class InMemoryGeographyRepository implements GeographyRepository {
  private countries = new Map<string, Country>();
  private regions = new Map<string, Region>();
  private cities = new Map<string, City>();
  private areas = new Map<string, ServiceArea>();
  private districts = new Map<string, District>();
  private governorates = new Map<string, Governorate>();
  private imports = new Map<string, GeographyImport>();

  /**
   * Geography is where the reference backend used to diverge most cheaply: a
   * city naming a country nobody inserted still answered `getCity`, and the
   * five keys registered here are the ones that make that impossible.
   */
  constructor(keys?: ReferenceKeys) {
    keys?.attach("country", this.countries);
    keys?.attach("region", this.regions);
    keys?.attach("city", this.cities);
    keys?.attach("service_area", this.areas);
    keys?.attach("district", this.districts);
    keys?.attach("governorate", this.governorates);
    keys?.attach("geography_import", this.imports);
  }

  async insertCountry(country: Country, _scope?: TransactionScope): Promise<void> {
    if (this.countries.has(country.country_code)) {
      throw new Error('duplicate key value violates unique constraint "country_pkey"');
    }
    journalMapWrite(_scope, this.countries, country.country_code);
    putRow("country", this.countries, country.country_code, country);
  }

  async fillCountry(
    countryCode: string,
    fill: CountryFill,
    importId: string,
    _scope?: TransactionScope,
  ): Promise<boolean> {
    const current = this.countries.get(countryCode);
    if (!current) return false;
    const fields = Object.keys(fill) as (keyof CountryFill)[];
    if (fields.length === 0 || fields.some((field) => current[field] !== null)) return false;
    journalMapWrite(_scope, this.countries, countryCode);
    putRow("country", this.countries, countryCode, { ...current, ...fill, source_import_id: importId });
    return true;
  }

  async fillRegion(regionId: string, nameEn: string, importId: string, _scope?: TransactionScope): Promise<boolean> {
    const current = this.regions.get(regionId);
    if (!current || current.name_en !== null) return false;
    journalMapWrite(_scope, this.regions, regionId);
    putRow("region", this.regions, regionId, { ...current, name_en: nameEn, source_import_id: importId });
    return true;
  }

  async fillCity(cityId: string, fill: CityFill, importId: string, _scope?: TransactionScope): Promise<boolean> {
    const current = this.cities.get(cityId);
    if (!current) return false;
    if (fill.name_en !== undefined && current.name_en !== null) return false;
    if (fill.coordinate_source !== undefined && current.coordinate_source !== null) return false;
    if (fill.governorate_id !== undefined && current.governorate_id !== null) return false;
    const added = (fill.legacy_codes ?? []).filter((code) => !current.legacy_codes.includes(code));
    const next: City = {
      ...current,
      ...(fill.name_en !== undefined ? { name_en: fill.name_en } : {}),
      ...(fill.coordinate_source !== undefined ? { coordinate_source: fill.coordinate_source } : {}),
      ...(fill.governorate_id !== undefined ? { governorate_id: fill.governorate_id } : {}),
      legacy_codes: [...current.legacy_codes, ...added],
      source_import_id: importId,
    };
    journalMapWrite(_scope, this.cities, cityId);
    putRow("city", this.cities, cityId, next);
    return true;
  }

  async listCountryCities(countryCode: string): Promise<readonly City[]> {
    return orderedBy(
      [...this.cities.values()].filter((row) => row.country_code === countryCode),
      (row) => row.name,
      (row) => row.city_id,
    );
  }

  /** `district_city_id_code_key`: a district code means one district per city. */
  async insertDistrict(district: District, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.districts.values()) {
      if (existing.district_id === district.district_id) continue;
      if (existing.city_id === district.city_id && existing.code === district.code) {
        throw new Error('duplicate key value violates unique constraint "district_city_id_code_key"');
      }
    }
    journalMapWrite(_scope, this.districts, district.district_id);
    putRow("district", this.districts, district.district_id, district);
  }

  async fillDistrict(districtId: string, point: DistrictPoint, importId: string, _scope?: TransactionScope): Promise<boolean> {
    const current = this.districts.get(districtId);
    if (!current || current.latitude !== null) return false;
    journalMapWrite(_scope, this.districts, districtId);
    putRow("district", this.districts, districtId, { ...current, ...point, source_import_id: importId });
    return true;
  }

  /** `governorate_country_code_code_key`: a governorate code means one governorate per country. */
  async insertGovernorate(governorate: Governorate, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.governorates.values()) {
      if (existing.governorate_id === governorate.governorate_id) continue;
      if (existing.country_code === governorate.country_code && existing.code === governorate.code) {
        throw new Error('duplicate key value violates unique constraint "governorate_country_code_code_key"');
      }
    }
    journalMapWrite(_scope, this.governorates, governorate.governorate_id);
    putRow("governorate", this.governorates, governorate.governorate_id, governorate);
  }

  async fillGovernorate(governorateId: string, nameEn: string, importId: string, _scope?: TransactionScope): Promise<boolean> {
    const current = this.governorates.get(governorateId);
    if (!current || current.name_en !== null) return false;
    journalMapWrite(_scope, this.governorates, governorateId);
    putRow("governorate", this.governorates, governorateId, { ...current, name_en: nameEn, source_import_id: importId });
    return true;
  }

  async listGovernorates(countryCode: string): Promise<readonly Governorate[]> {
    return orderedBy(
      [...this.governorates.values()].filter((row) => row.country_code === countryCode),
      (row) => row.code,
    );
  }

  /** By code, unique inside the city, so the order is total. */
  async listDistricts(cityId: string): Promise<readonly District[]> {
    return orderedBy(
      [...this.districts.values()].filter((row) => row.city_id === cityId),
      (row) => row.code,
    );
  }

  async insertImport(record: GeographyImport, _scope?: TransactionScope): Promise<void> {
    if (this.imports.has(record.import_id)) {
      throw new Error('duplicate key value violates unique constraint "geography_import_pkey"');
    }
    journalMapWrite(_scope, this.imports, record.import_id);
    putRow("geography_import", this.imports, record.import_id, record);
  }

  async getImport(importId: string): Promise<GeographyImport | undefined> {
    return this.imports.get(importId);
  }

  async listImports(dataset?: string): Promise<readonly GeographyImport[]> {
    const rows = [...this.imports.values()].filter((row) => dataset === undefined || row.dataset === dataset);
    return [...rows].sort((a, b) =>
      a.imported_at === b.imported_at
        ? a.import_id < b.import_id ? -1 : a.import_id > b.import_id ? 1 : 0
        : a.imported_at < b.imported_at ? 1 : -1,
    );
  }

  /**
   * Mirrors the Postgres `on conflict do update`: an existing row keeps every
   * column the upsert does not set (the English name, locale, time zone and
   * provenance an import filled).
   */
  async upsertCountry(country: Country, _scope?: TransactionScope): Promise<void> {
    const current = this.countries.get(country.country_code);
    const next: Country = current
      ? { ...current, name: country.name, default_currency: country.default_currency, status: country.status }
      : country;
    journalMapWrite(_scope, this.countries, country.country_code);
    putRow("country", this.countries, country.country_code, next);
  }
  async getCountry(countryCode: string): Promise<Country | undefined> {
    return this.countries.get(countryCode);
  }
  /** By code, which is what `select ... order by country_code` returns. */
  async listCountries(): Promise<readonly Country[]> {
    return orderedBy(this.countries.values(), (row) => row.country_code);
  }
  /**
   * `region_country_code_code_key`: a region code is unique inside its country,
   * so a service area resolved by code cannot mean two places.
   */
  async insertRegion(region: Region, _scope?: TransactionScope): Promise<void> {
    for (const existing of this.regions.values()) {
      if (existing.region_id === region.region_id) continue;
      if (existing.country_code === region.country_code && existing.code === region.code) {
        throw new Error(
          'duplicate key value violates unique constraint "region_country_code_code_key"',
        );
      }
    }
    journalMapWrite(_scope, this.regions, region.region_id);
    putRow("region", this.regions, region.region_id, region);
  }
  async getRegion(regionId: string): Promise<Region | undefined> {
    return this.regions.get(regionId);
  }
  async findRegion(countryCode: string, code: string): Promise<Region | undefined> {
    return [...this.regions.values()].find((row) => row.country_code === countryCode && row.code === code);
  }
  /** By code: unique inside the country, so the order is total. */
  async listRegions(countryCode: string): Promise<readonly Region[]> {
    return orderedBy(
      [...this.regions.values()].filter((row) => row.country_code === countryCode),
      (row) => row.code,
    );
  }
  /**
   * `city_country_code_city_code_key`: a source code means one city per
   * country. `NULL` codes never collide, exactly as in Postgres.
   */
  async insertCity(city: City, _scope?: TransactionScope): Promise<void> {
    if (city.city_code !== null) {
      for (const existing of this.cities.values()) {
        if (existing.city_id === city.city_id) continue;
        if (existing.country_code === city.country_code && existing.city_code === city.city_code) {
          throw new Error(
            'duplicate key value violates unique constraint "city_country_code_city_code_key"',
          );
        }
      }
    }
    journalMapWrite(_scope, this.cities, city.city_id);
    putRow("city", this.cities, city.city_id, city);
  }
  async getCity(cityId: string): Promise<City | undefined> {
    return this.cities.get(cityId);
  }
  /** By name, then id: two cities may share a name, and the SQL says so too. */
  async listCities(regionId: string): Promise<readonly City[]> {
    return orderedBy(
      [...this.cities.values()].filter((row) => row.region_id === regionId),
      (row) => row.name,
      (row) => row.city_id,
    );
  }
  async insertServiceArea(area: ServiceArea, _scope?: TransactionScope): Promise<void> {
    journalMapWrite(_scope, this.areas, area.service_area_id);
    putRow("service_area", this.areas, area.service_area_id, area);
  }
  async getServiceArea(serviceAreaId: string): Promise<ServiceArea | undefined> {
    return this.areas.get(serviceAreaId);
  }
  /** By name, then id, with or without the country filter. */
  async listServiceAreas(countryCode?: string): Promise<readonly ServiceArea[]> {
    const rows = [...this.areas.values()];
    return orderedBy(
      countryCode ? rows.filter((row) => row.country_code === countryCode) : rows,
      (row) => row.name,
      (row) => row.service_area_id,
    );
  }
}
