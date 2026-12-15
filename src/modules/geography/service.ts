import type { AuditLog } from "../../platform/audit/audit.js";
import type { TransactionBoundary } from "../../platform/persistence/transaction.js";
import { withTransaction, type UnitOfWork } from "../../platform/eventing/unit-of-work.js";
import { conflict, invalid, notFound } from "../../platform/errors.js";
import { newId, assertId } from "../../platform/ids.js";
import {
  assertCountryCode,
  assertPoint,
  covers,
  distanceMetres,
  type City,
  type Country,
  type District,
  type GeographyImport,
  type Governorate,
  type ImportOutcome,
  type Point,
  type Region,
  type ServiceArea,
} from "./domain.js";
import type { GeographyRepository } from "./repository.js";
import { systemClock, type Clock } from "../../platform/clock.js";
import {
  datasetProblems,
  datasetSha256,
  districtPoint,
  planImport,
  planIsEmpty,
  type GeographyDataset,
  type ImportPlan,
  type StoredGeography,
} from "./dataset.js";

/** What an import did, or would do; also what `geography_import.report` stores. */
export interface ImportReport {
  import_id: string | null;
  dataset: string;
  version: string;
  content_sha256: string;
  test_only: boolean;
  outcome: ImportOutcome;
  dry_run: boolean;
  created: { country: number; regions: number; governorates: number; cities: number; districts: number };
  fills: ImportPlan["fills"];
  drift: ImportPlan["drift"];
  absent_from_source: ImportPlan["absent_from_source"];
}

/**
 * Reference geography service. Reads are the hot path for both products;
 * writes are administrative and audited. No events are published: reference
 * data changes rarely and consumers read it through the API (ADR 0009 —
 * events carry business facts, not reference-table churn).
 */
export class GeographyService {
  constructor(
    private readonly repo: GeographyRepository,
    private readonly audit: AuditLog,
    private readonly boundary: TransactionBoundary,
    private readonly clock: Clock = systemClock,
  ) {}

  /**
   * Reference-data writes publish no event (ADR 0009) but are still
   * transactional, because the row and the audit entry describing it have to
   * land together. This was B-9.
   */
  private get tx() {
    return { boundary: this.boundary, audit: this.audit };
  }

  async registerCountry(input: {
    country_code: string;
    name: string;
    default_currency: string;
    correlation_id: string;
  }): Promise<Country> {
    const countryCode = this.countryCode(input.country_code);
    if (!input.name.trim()) throw invalid("name is required");
    const currency = input.default_currency.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw invalid("default_currency must be an ISO 4217 code");
    const country: Country = {
      country_code: countryCode,
      name: input.name.trim(),
      name_en: null,
      default_currency: currency,
      default_locale: null,
      default_timezone: null,
      status: "active",
      source_import_id: null,
    };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.upsertCountry(country, scope));
      uow.audit({
        actor_type: "service",
        actor_id: null,
        action: "geography.country.registered",
        entity_type: "country",
        entity_id: countryCode,
        correlation_id: input.correlation_id,
        metadata: { default_currency: currency },
      });
    });
    // The v1 upsert replaces only name, currency and status; columns an import
    // filled (name_en, locale, time zone, provenance) survive it, so answer with
    // the stored row rather than the input.
    return (await this.repo.getCountry(countryCode)) ?? country;
  }

  async addRegion(input: { country_code: string; code: string; name: string; correlation_id: string }): Promise<Region> {
    const countryCode = this.countryCode(input.country_code);
    await this.requireCountry(countryCode);
    const code = input.code.trim().toUpperCase();
    if (!code) throw invalid("code is required");
    const existing = await this.repo.findRegion(countryCode, code);
    if (existing) return existing;
    const region: Region = {
      region_id: newId(),
      country_code: countryCode,
      code,
      name: input.name.trim() || code,
      name_en: null,
      status: "active",
      source_import_id: null,
    };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertRegion(region, scope));
      uow.audit({
        actor_type: "service",
        actor_id: null,
        action: "geography.region.added",
        entity_type: "region",
        entity_id: region.region_id,
        correlation_id: input.correlation_id,
        metadata: { country_code: countryCode, code },
      });
    });
    return region;
  }

  async addCity(input: {
    region_id: string;
    name: string;
    latitude: number;
    longitude: number;
    correlation_id: string;
  }): Promise<City> {
    assertId("region_id", input.region_id);
    const region = await this.repo.getRegion(input.region_id);
    if (!region) throw notFound("region not found");
    if (!input.name.trim()) throw invalid("name is required");
    this.point({ latitude: input.latitude, longitude: input.longitude });
    const city: City = {
      city_id: newId(),
      region_id: region.region_id,
      governorate_id: null,
      country_code: region.country_code,
      name: input.name.trim(),
      name_en: null,
      city_code: null,
      legacy_codes: [],
      latitude: input.latitude,
      longitude: input.longitude,
      coordinate_source: null,
      status: "active",
      source_import_id: null,
    };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertCity(city, scope));
      uow.audit({
        actor_type: "service",
        actor_id: null,
        action: "geography.city.added",
        entity_type: "city",
        entity_id: city.city_id,
        correlation_id: input.correlation_id,
        metadata: { region_id: region.region_id },
      });
    });
    return city;
  }

  async defineServiceArea(input: {
    city_id: string;
    name: string;
    radius_metres: number;
    centre_latitude?: number;
    centre_longitude?: number;
    correlation_id: string;
  }): Promise<ServiceArea> {
    assertId("city_id", input.city_id);
    const city = await this.repo.getCity(input.city_id);
    if (!city) throw notFound("city not found");
    if (!input.name.trim()) throw invalid("name is required");
    if (!Number.isFinite(input.radius_metres) || input.radius_metres <= 0) {
      throw invalid("radius_metres must be a positive number");
    }
    if (input.radius_metres > 500_000) throw conflict("radius_metres exceeds the reference-data limit");
    const centre = this.point({
      latitude: input.centre_latitude ?? city.latitude,
      longitude: input.centre_longitude ?? city.longitude,
    });
    const area: ServiceArea = {
      service_area_id: newId(),
      city_id: city.city_id,
      country_code: city.country_code,
      name: input.name.trim(),
      name_en: null,
      centre_latitude: centre.latitude,
      centre_longitude: centre.longitude,
      radius_metres: Math.round(input.radius_metres),
      status: "active",
    };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertServiceArea(area, scope));
      uow.audit({
        actor_type: "service",
        actor_id: null,
        action: "geography.service_area.defined",
        entity_type: "service_area",
        entity_id: area.service_area_id,
        correlation_id: input.correlation_id,
        metadata: { city_id: city.city_id, radius_metres: area.radius_metres },
      });
    });
    return area;
  }

  /**
   * Imports one dataset snapshot. Rows are created and `null` columns filled;
   * a stored value is never changed. Any disagreement with storage refuses the
   * whole import: nothing reference-wise is written, and the refusal itself is
   * recorded in `geography_import` with the drift report, so an operator can
   * see what the source says and decide. Every attempt that reaches storage is
   * recorded with its source, edition, licence, retrieval date and content
   * hash, and every row it creates or fills points back at that record.
   *
   * `dry_run` plans and reports without writing anything at all.
   */
  async importDataset(
    dataset: GeographyDataset,
    options: { correlation_id: string; dry_run?: boolean },
  ): Promise<ImportReport> {
    const problems = datasetProblems(dataset);
    if (problems.length > 0) throw invalid("dataset is invalid", { problems });
    const sha = datasetSha256(dataset);
    const stored = await this.stored(dataset.country.country_code);
    const plan = planImport(dataset, stored);
    const outcome: ImportOutcome =
      plan.drift.length > 0 ? "refused" : planIsEmpty(plan) ? "unchanged" : "applied";
    const dryRun = options.dry_run === true;
    const importId = dryRun ? null : newId();
    const report: ImportReport = {
      import_id: importId,
      dataset: dataset.dataset,
      version: dataset.version,
      content_sha256: sha,
      test_only: dataset.provenance.test_only,
      outcome,
      dry_run: dryRun,
      created: {
        country: plan.country.create ? 1 : 0,
        regions: plan.regions.create.length,
        governorates: plan.governorates.create.length,
        cities: plan.cities.create.length,
        districts: plan.districts.create.length,
      },
      fills: plan.fills,
      drift: plan.drift,
      absent_from_source: plan.absent_from_source,
    };
    if (importId === null) return report;
    const p = dataset.provenance;
    const record: GeographyImport = {
      import_id: importId,
      dataset: dataset.dataset,
      dataset_version: dataset.version,
      source: p.source,
      source_edition: p.edition,
      source_url: p.source_url,
      licence: p.licence,
      retrieved_on: p.retrieved_on,
      content_sha256: sha,
      test_only: p.test_only,
      outcome,
      report: { ...report } as unknown as Record<string, unknown>,
      correlation_id: options.correlation_id,
      imported_at: this.clock.now().toISOString(),
    };
    await withTransaction(this.tx, (uow) => {
      uow.stage((scope) => this.repo.insertImport(record, scope));
      if (outcome === "applied") this.stageApply(uow, dataset, plan, stored, importId);
      uow.audit({
        actor_type: "service",
        actor_id: null,
        action: `geography.import.${outcome}`,
        entity_type: "geography_import",
        entity_id: importId,
        correlation_id: options.correlation_id,
        metadata: {
          dataset: dataset.dataset,
          version: dataset.version,
          content_sha256: sha,
          test_only: p.test_only,
          created: report.created,
          fills: plan.fills.length,
          drift: plan.drift.length,
        },
      });
    });
    return report;
  }

  async imports(dataset?: string): Promise<readonly GeographyImport[]> {
    return await this.repo.listImports(dataset);
  }

  async districts(cityId: string): Promise<readonly District[]> {
    assertId("city_id", cityId);
    if (!await this.repo.getCity(cityId)) throw notFound("city not found");
    return await this.repo.listDistricts(cityId);
  }

  /** Governorates of a country, by code. Not on the v1 wire (ADR 0034). */
  async governorates(countryCode: string): Promise<readonly Governorate[]> {
    const code = this.countryCode(countryCode);
    await this.requireCountry(code);
    return await this.repo.listGovernorates(code);
  }

  private async stored(countryCode: string): Promise<StoredGeography> {
    const country = await this.repo.getCountry(countryCode);
    const regions = country ? await this.repo.listRegions(countryCode) : [];
    const governorates = country ? await this.repo.listGovernorates(countryCode) : [];
    const cities = country ? await this.repo.listCountryCities(countryCode) : [];
    const districts = new Map<string, readonly District[]>();
    for (const city of cities) districts.set(city.city_id, await this.repo.listDistricts(city.city_id));
    return { country, regions, governorates, cities, districts };
  }

  /**
   * Stages every write of an applied plan. A fill whose guard finds the column
   * no longer `null` means another writer got there between plan and apply;
   * that is a conflict, and the whole transaction — the import record
   * included — rolls back rather than overwriting it.
   */
  private stageApply(
    uow: UnitOfWork,
    dataset: GeographyDataset,
    plan: ImportPlan,
    stored: StoredGeography,
    importId: string,
  ): void {
    const c = dataset.country;
    const countryCode = c.country_code;
    const lost = (what: string) => {
      throw conflict(`${what} changed while the import was being applied; re-run to re-plan`);
    };
    if (plan.country.create) {
      const country: Country = {
        country_code: countryCode,
        name: c.name_ar,
        name_en: c.name_en,
        default_currency: c.default_currency,
        default_locale: c.default_locale,
        default_timezone: c.default_timezone,
        status: "active",
        source_import_id: importId,
      };
      uow.stage((scope) => this.repo.insertCountry(country, scope));
    } else if (Object.keys(plan.country.fill).length > 0) {
      uow.stage(async (scope) => {
        if (!await this.repo.fillCountry(countryCode, plan.country.fill, importId, scope)) lost(`country ${countryCode}`);
      });
    }
    const regionIds = new Map(stored.regions.map((region) => [region.code, region.region_id]));
    for (const record of plan.regions.create) {
      const region: Region = {
        region_id: newId(),
        country_code: countryCode,
        code: record.code,
        name: record.name_ar,
        name_en: record.name_en,
        status: "active",
        source_import_id: importId,
      };
      regionIds.set(record.code, region.region_id);
      uow.stage((scope) => this.repo.insertRegion(region, scope));
    }
    for (const { region, name_en } of plan.regions.fill) {
      uow.stage(async (scope) => {
        if (!await this.repo.fillRegion(region.region_id, name_en, importId, scope)) lost(`region ${region.code}`);
      });
    }
    const governorateIds = new Map(stored.governorates.map((g) => [g.code, g.governorate_id]));
    for (const record of plan.governorates.create) {
      const regionId = regionIds.get(record.region_code);
      if (regionId === undefined) throw invalid(`region ${record.region_code} is unknown`);
      const governorate: Governorate = {
        governorate_id: newId(),
        region_id: regionId,
        country_code: countryCode,
        code: record.code,
        name: record.name_ar,
        name_en: record.name_en,
        status: "active",
        source_import_id: importId,
      };
      governorateIds.set(record.code, governorate.governorate_id);
      uow.stage((scope) => this.repo.insertGovernorate(governorate, scope));
    }
    for (const { governorate, name_en } of plan.governorates.fill) {
      uow.stage(async (scope) => {
        if (!await this.repo.fillGovernorate(governorate.governorate_id, name_en, importId, scope)) {
          lost(`governorate ${governorate.code}`);
        }
      });
    }
    const governorateId = (code: string | null | undefined): string | null => {
      if (code === null || code === undefined) return null;
      const id = governorateIds.get(code);
      if (id === undefined) throw invalid(`governorate ${code} is unknown`);
      return id;
    };
    const cityIds = new Map<string, string>();
    for (const city of stored.cities) if (city.city_code !== null) cityIds.set(city.city_code, city.city_id);
    for (const record of plan.cities.create) {
      const regionId = regionIds.get(record.region_code);
      if (regionId === undefined) throw invalid(`region ${record.region_code} is unknown`);
      const city: City = {
        city_id: newId(),
        region_id: regionId,
        governorate_id: governorateId(record.governorate_code),
        country_code: countryCode,
        name: record.name_ar,
        name_en: record.name_en,
        city_code: record.city_code,
        legacy_codes: [...record.legacy_codes],
        latitude: record.latitude,
        longitude: record.longitude,
        coordinate_source: record.coordinate_source,
        status: "active",
        source_import_id: importId,
      };
      cityIds.set(record.city_code, city.city_id);
      uow.stage((scope) => this.repo.insertCity(city, scope));
    }
    for (const { city, governorate_code, ...rest } of plan.cities.fill) {
      const governorate = governorateId(governorate_code);
      const fill = governorate === null ? rest : { ...rest, governorate_id: governorate };
      uow.stage(async (scope) => {
        if (!await this.repo.fillCity(city.city_id, fill, importId, scope)) lost(`city ${city.city_code ?? city.city_id}`);
      });
    }
    for (const record of plan.districts.create) {
      const cityId = cityIds.get(record.city_code);
      if (cityId === undefined) throw invalid(`city ${record.city_code} is unknown`);
      const point = districtPoint(record);
      if (point === "partial") throw invalid(`district ${record.city_code}/${record.code}: partial coordinates`);
      const district: District = {
        district_id: newId(),
        city_id: cityId,
        country_code: countryCode,
        code: record.code,
        name: record.name_ar,
        name_en: record.name_en,
        latitude: point?.latitude ?? null,
        longitude: point?.longitude ?? null,
        coordinate_source: point?.coordinate_source ?? null,
        status: "active",
        source_import_id: importId,
      };
      uow.stage((scope) => this.repo.insertDistrict(district, scope));
    }
    for (const { district, city_code, ...point } of plan.districts.fill) {
      uow.stage(async (scope) => {
        if (!await this.repo.fillDistrict(district.district_id, point, importId, scope)) {
          lost(`district ${city_code}/${district.code}`);
        }
      });
    }
  }

  async countries(): Promise<readonly Country[]> {
    return await this.repo.listCountries();
  }

  async regions(countryCode: string): Promise<readonly Region[]> {
    const code = this.countryCode(countryCode);
    await this.requireCountry(code);
    return await this.repo.listRegions(code);
  }

  async cities(regionId: string): Promise<readonly City[]> {
    if (!await this.repo.getRegion(regionId)) throw notFound("region not found");
    return await this.repo.listCities(regionId);
  }

  async requireServiceArea(serviceAreaId: string): Promise<ServiceArea> {
    const area = await this.repo.getServiceArea(serviceAreaId);
    if (!area) throw notFound("service area not found");
    return area;
  }

  /**
   * Resolves which active service areas contain a point, nearest centre first.
   * This is a reference lookup, not dispatch: it says where the platform
   * operates, never who is available or how to get there.
   */
  async resolve(
    point: Point,
    options: { country_code?: string } = {},
  ): Promise<readonly { service_area: ServiceArea; distance_metres: number }[]> {
    const target = this.point(point);
    const within = options.country_code ? this.countryCode(options.country_code) : undefined;
    const areas = await this.repo.listServiceAreas(within);
    return areas
      .filter((area) => covers(area, target))
      .map((area) => ({
        service_area: area,
        distance_metres: distanceMetres(
          { latitude: area.centre_latitude, longitude: area.centre_longitude },
          target,
        ),
      }))
      .sort((a, b) => a.distance_metres - b.distance_metres);
  }

  private async requireCountry(countryCode: string): Promise<Country> {
    const country = await this.repo.getCountry(countryCode);
    if (!country) throw notFound("country not found");
    return country;
  }

  private countryCode(value: string): string {
    try {
      return assertCountryCode(value);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : "invalid country_code");
    }
  }

  private point(point: Point): Point {
    try {
      return assertPoint(point);
    } catch (error) {
      throw invalid(error instanceof Error ? error.message : "invalid coordinates");
    }
  }
}
