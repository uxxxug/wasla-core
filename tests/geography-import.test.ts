/**
 * Geography import: bilingual names, drift refusal, provenance.
 *
 * Every case runs against the in-memory store and against real Postgres
 * (skipped only when DATABASE_URL is absent, as in every adapter test). The
 * defects these cases pin down were measured on main at 743920c:
 *
 * - D1 the seed wrote only `name_ar`; no table had a column for English names;
 * - D2 a re-run silently overwrote an edited country name;
 * - D4 source and edition were only a log line, never stored.
 *
 * The city/district dataset below is FICTIONAL TEST DATA (`test_only: true`):
 * the names, codes and coordinates are invented for the test and describe no
 * real place. No licensed city or district source has been obtained; see
 * docs/geography-registry.md §External data required.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createCoreApp, type CoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  memoryPersistence,
  postgresPersistence,
  type Persistence,
} from "../src/platform/persistence/backends.js";
import { NO_SCOPE } from "../src/platform/persistence/transaction.js";
import {
  DATASET_FORMAT,
  canonicalJson,
  datasetProblems,
  datasetSha256,
  type GeographyDataset,
} from "../src/modules/geography/dataset.js";
import { SAUDI_GEOGRAPHY, SAUDI_REGIONS } from "../src/modules/geography/sa-registry.js";
import { registryDataset, seedSaudiGeography } from "../src/modules/geography/sa-seed.js";
import { CliUsageError, EXIT_REFUSED, loadDataset, main, parseArgs, seedInto } from "../src/modules/geography/seed-cli.js";
import { cityV1, countryV1, regionV1, serviceAreaV1 } from "../src/modules/geography/v1.js";
import { loadContract, violations, type Yaml } from "./support/openapi.js";

const url = process.env["DATABASE_URL"];
const START = new Date("2026-12-13T09:00:00.000Z");
const TABLES = `geography_import, district, service_area, city, governorate, region, country, audit_entry`;

interface Backend {
  readonly name: string;
  readonly enabled: boolean;
  make(): Promise<{ core: CoreApp; store: Persistence }>;
  close(): Promise<void>;
}

let pool: import("pg").Pool | undefined;

const backends: Backend[] = [
  {
    name: "memory",
    enabled: true,
    async make() {
      const clock = new FixedClock(START);
      const store = memoryPersistence(clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
    async close() {},
  },
  {
    name: "postgres",
    enabled: Boolean(url),
    async make() {
      if (!pool) {
        const { Pool } = await import("pg");
        pool = new Pool({ connectionString: url, max: 4 });
      }
      await pool.query(`truncate ${TABLES} restart identity cascade`);
      const clock = new FixedClock(START);
      const store = postgresPersistence(pool as never, clock);
      return { core: createCoreApp({ clock, persistence: store, rateLimit: false }), store };
    },
    async close() {
      await pool?.end();
      pool = undefined;
    },
  },
];

/** FICTIONAL. Two invented cities and districts under the real region SA-01. */
function fixture(): GeographyDataset {
  return {
    format: DATASET_FORMAT,
    dataset: "test.sa.cities",
    version: "test.1",
    provenance: {
      source: "WASLA test fixture (fictional, not a real place)",
      edition: "test-edition-1",
      source_url: null,
      licence: null,
      retrieved_on: "2026-12-13",
      test_only: true,
      scope: "fictional cities and districts for tests only",
    },
    country: { ...registryDataset().country },
    regions: registryDataset().regions,
    cities: [
      {
        region_code: "SA-01",
        city_code: "TEST-C-0001",
        name_ar: "مدينة الاختبار الأولى",
        name_en: "Test City One",
        latitude: 24.5,
        longitude: 46.5,
        coordinate_source: "fictional test coordinate",
        legacy_codes: ["TEST-C-OLD-0001"],
      },
      {
        region_code: "SA-01",
        city_code: "TEST-C-0002",
        name_ar: "مدينة الاختبار الثانية",
        name_en: null,
        latitude: 25.1,
        longitude: 45.9,
        coordinate_source: "fictional test coordinate",
        legacy_codes: [],
      },
    ],
    districts: [
      { city_code: "TEST-C-0001", code: "TEST-D-01", name_ar: "حي الاختبار أ", name_en: "Test District A" },
      { city_code: "TEST-C-0001", code: "TEST-D-02", name_ar: "حي الاختبار ب", name_en: null },
    ],
  };
}

/**
 * FICTIONAL. The city fixture plus two invented governorates (one in SA-01,
 * one in SA-02), the first city placed in the first governorate, and a point
 * on the first district. None of it describes a real place.
 */
function governorateFixture(): GeographyDataset {
  const base = fixture();
  return {
    ...base,
    dataset: "test.sa.governorates",
    governorates: [
      { region_code: "SA-01", code: "TEST-G-01", name_ar: "محافظة الاختبار الأولى", name_en: "Test Governorate One" },
      { region_code: "SA-02", code: "TEST-G-02", name_ar: "محافظة الاختبار الثانية", name_en: null },
    ],
    cities: [{ ...base.cities[0]!, governorate_code: "TEST-G-01" }, { ...base.cities[1]!, governorate_code: null }],
    districts: [
      { ...base.districts[0]!, latitude: 24.51, longitude: 46.51, coordinate_source: "fictional test coordinate" },
      base.districts[1]!,
    ],
  };
}

describe("geography dataset validation (pure)", () => {
  it("accepts the shipped registry and the fictional fixture", () => {
    expect(datasetProblems(registryDataset())).toEqual([]);
    expect(datasetProblems(fixture())).toEqual([]);
    expect(datasetProblems(governorateFixture())).toEqual([]);
  });

  it("an absent governorate list leaves the shipped registry's fingerprint unchanged", () => {
    expect(registryDataset().governorates).toBeUndefined();
    expect(datasetSha256(registryDataset())).toBe("aec7417fe946480cce3140d24fd11a70b7a6c5cf1db62941d204db4fc5fc754c");
  });

  const gcases: [string, (d: GeographyDataset) => GeographyDataset, RegExp][] = [
    ["non-test governorate data without a licence", (d) => ({ ...d, cities: [], districts: [], provenance: { ...d.provenance, test_only: false } }), /needs provenance\.licence/],
    ["a malformed governorate code", (d) => ({ ...d, governorates: [{ ...d.governorates![0]!, code: "bad code" }, d.governorates![1]!] }), /code is malformed/],
    ["a duplicate governorate code", (d) => ({ ...d, governorates: [d.governorates![0]!, { ...d.governorates![1]!, code: "TEST-G-01" }] }), /duplicate code/],
    ["a governorate in a region the dataset lacks", (d) => ({ ...d, governorates: [d.governorates![0]!, { ...d.governorates![1]!, region_code: "SA-99" }] }), /region SA-99 is not in the dataset/],
    ["a governorate without an Arabic name", (d) => ({ ...d, governorates: [{ ...d.governorates![0]!, name_ar: " " }, d.governorates![1]!] }), /name_ar is required/],
    ["a city in a governorate the dataset lacks", (d) => ({ ...d, cities: [{ ...d.cities[0]!, governorate_code: "TEST-G-99" }, d.cities[1]!] }), /governorate TEST-G-99 is not in the dataset/],
    ["a city whose governorate is in another region", (d) => ({ ...d, cities: [{ ...d.cities[0]!, governorate_code: "TEST-G-02" }, d.cities[1]!] }), /is in region SA-02, not SA-01/],
    ["a district point without a source", (d) => ({ ...d, districts: [{ ...d.districts[0]!, coordinate_source: null }, d.districts[1]!] }), /come together or not at all/],
    ["a district point with only a latitude", (d) => ({ ...d, districts: [{ ...d.districts[1]!, latitude: 24.5 }] }), /come together or not at all/],
    ["a district at the (0,0) missing-value point", (d) => ({ ...d, districts: [{ ...d.districts[0]!, latitude: 0, longitude: 0 }, d.districts[1]!] }), /\(0, 0\)/],
    ["a district latitude off the planet", (d) => ({ ...d, districts: [{ ...d.districts[0]!, latitude: -91 }, d.districts[1]!] }), /latitude must be between/],
  ];
  for (const [what, mutate, message] of gcases) {
    it(`refuses ${what}`, () => {
      expect(datasetProblems(mutate(governorateFixture())).join("\n")).toMatch(message);
    });
  }

  it("hashes canonically: key order does not change the hash, content does", () => {
    const a = registryDataset();
    const reordered = JSON.parse(canonicalJson(a)) as GeographyDataset;
    const shuffled = Object.fromEntries(Object.entries(reordered).reverse()) as unknown as GeographyDataset;
    expect(Object.keys(shuffled)[0]).not.toBe(Object.keys(a)[0]);
    expect(datasetSha256(shuffled)).toBe(datasetSha256(a));
    expect(datasetSha256(a)).toMatch(/^[0-9a-f]{64}$/);
    const changed = { ...a, regions: [{ ...a.regions[0]!, name_en: "Riyadh Region" }, ...a.regions.slice(1)] };
    expect(datasetSha256(changed)).not.toBe(datasetSha256(a));
  });

  const cases: [string, (d: GeographyDataset) => GeographyDataset, RegExp][] = [
    ["non-test city data without a licence", (d) => ({ ...d, provenance: { ...d.provenance, test_only: false } }), /needs provenance\.licence/],
    ["non-test city data without a source URL", (d) => ({ ...d, provenance: { ...d.provenance, test_only: false, licence: "X" } }), /needs provenance\.source_url/],
    ["an impossible retrieval date", (d) => ({ ...d, provenance: { ...d.provenance, retrieved_on: "2026-02-30" } }), /retrieved_on/],
    ["a missing edition", (d) => ({ ...d, provenance: { ...d.provenance, edition: " " } }), /edition is required/],
    ["a region code of another country", (d) => ({ ...d, regions: [{ code: "AE-01", name_ar: "x", name_en: null }] }), /not an ISO 3166-2 code of SA/],
    ["a non-canonical locale", (d) => ({ ...d, country: { ...d.country, default_locale: "ar_SA" } }), /default_locale/],
    ["a fixed offset instead of a time zone", (d) => ({ ...d, country: { ...d.country, default_timezone: "UTC+3" } }), /default_timezone/],
    ["the (0,0) missing-value point", (d) => ({ ...d, cities: [{ ...d.cities[0]!, latitude: 0, longitude: 0 }] }), /\(0, 0\)/],
    ["a latitude off the planet", (d) => ({ ...d, cities: [{ ...d.cities[0]!, latitude: 91 }] }), /latitude must be between/],
    ["coordinates without a source", (d) => ({ ...d, cities: [{ ...d.cities[0]!, coordinate_source: " " }] }), /coordinate_source is required/],
    ["duplicate city codes", (d) => ({ ...d, cities: [d.cities[0]!, { ...d.cities[1]!, city_code: "TEST-C-0001" }] }), /duplicate city_code/],
    ["a malformed city code", (d) => ({ ...d, cities: [{ ...d.cities[0]!, city_code: "bad code" }], districts: [] }), /city_code is malformed/],
    ["a legacy code that is another city's current code", (d) => ({ ...d, cities: [d.cities[0]!, { ...d.cities[1]!, legacy_codes: ["TEST-C-0001"] }] }), /another city's current code/],
    ["a legacy code claimed twice", (d) => ({ ...d, cities: [d.cities[0]!, { ...d.cities[1]!, legacy_codes: ["TEST-C-OLD-0001"] }] }), /also claimed/],
    ["a city in a region the dataset lacks", (d) => ({ ...d, cities: [{ ...d.cities[0]!, region_code: "SA-99" }], districts: [] }), /region SA-99 is not in the dataset/],
    ["a district of an unknown city", (d) => ({ ...d, districts: [{ ...d.districts[0]!, city_code: "TEST-C-9999" }] }), /city TEST-C-9999 is not in the dataset/],
    ["a duplicate district code in one city", (d) => ({ ...d, districts: [d.districts[0]!, { ...d.districts[1]!, code: "TEST-D-01" }] }), /duplicate code in the city/],
    ["an empty English name (null means absent; blank is an error)", (d) => ({ ...d, regions: [{ ...d.regions[0]!, name_en: " " }, ...d.regions.slice(1)] }), /name_en must be null or non-empty/],
    ["a wrong format marker", (d) => ({ ...d, format: "other" as typeof DATASET_FORMAT }), /format must be/],
  ];
  for (const [what, mutate, message] of cases) {
    it(`refuses ${what}`, () => {
      expect(datasetProblems(mutate(fixture())).join("\n")).toMatch(message);
    });
  }
});

describe("v1 projections keep core-v1 response shapes closed", () => {
  const contract = loadContract();
  const schemas = (contract.document["components"] as Record<string, Yaml>)["schemas"] as Record<string, Yaml>;
  const fullCountry = {
    country_code: "SA",
    name: "المملكة العربية السعودية",
    name_en: "Saudi Arabia",
    default_currency: "SAR",
    default_locale: "ar-SA",
    default_timezone: "Asia/Riyadh",
    status: "active" as const,
    source_import_id: "00000000-0000-4000-8000-000000000001",
  };
  it("strips every field core-v1 does not document", () => {
    expect(violations(countryV1(fullCountry), schemas["Country"]!)).toEqual([]);
    // The gate the HTTP tests use would refuse the domain object as-is.
    expect(violations(fullCountry, schemas["Country"]!).length).toBeGreaterThan(0);
    const region = {
      region_id: "00000000-0000-4000-8000-000000000002",
      country_code: "SA",
      code: "SA-01",
      name: "الرياض",
      name_en: "Riyadh",
      status: "active" as const,
      source_import_id: null,
    };
    expect(violations(regionV1(region), schemas["Region"]!)).toEqual([]);
    const city = {
      city_id: "00000000-0000-4000-8000-000000000003",
      region_id: region.region_id,
      governorate_id: null,
      country_code: "SA",
      name: "x",
      name_en: "x",
      city_code: "TEST-C-0001",
      legacy_codes: ["TEST-C-OLD-0001"],
      latitude: 24.5,
      longitude: 46.5,
      coordinate_source: "fictional test coordinate",
      status: "active" as const,
      source_import_id: null,
    };
    expect(violations(cityV1(city), schemas["City"]!)).toEqual([]);
    expect(Object.keys(cityV1(city)).sort()).toEqual(
      ["city_id", "country_code", "latitude", "longitude", "name", "region_id", "status"],
    );
    const area = {
      service_area_id: "00000000-0000-4000-8000-000000000004",
      city_id: city.city_id,
      country_code: "SA",
      name: "x",
      name_en: "x",
      centre_latitude: 24.5,
      centre_longitude: 46.5,
      radius_metres: 1000,
      status: "active" as const,
    };
    expect(violations(serviceAreaV1(area), schemas["ServiceArea"]!)).toEqual([]);
  });
});

describe("geography seed CLI arguments", () => {
  it("answers --help with usage before reading a dataset or opening a database", async () => {
    const lines: string[] = [];
    const code = await main(["--help"], {
      write: (line) => lines.push(line),
      open: () => {
        throw new Error("--help must not open persistence");
      },
    });
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("npm run geography:seed");
  });

  it("parses --dry-run and --dataset, and rejects anything else", () => {
    expect(parseArgs([])).toEqual({ dry_run: false, dataset_path: null });
    expect(parseArgs(["--dry-run", "--dataset", "x.json"])).toEqual({ dry_run: true, dataset_path: "x.json" });
    expect(() => parseArgs(["--dataset"])).toThrow(CliUsageError);
    expect(() => parseArgs(["--force"])).toThrow(/unexpected argument: --force/);
  });

  it("refuses a test_only dataset file before opening any database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "geo-"));
    try {
      const path = join(dir, "fixture.json");
      writeFileSync(path, JSON.stringify(fixture()));
      expect(loadDataset(path).dataset).toBe("test.sa.cities");
      await expect(seedInto(memoryPersistence(new FixedClock()), () => {}, loadDataset(path))).rejects.toThrow(
        /refusing a test_only dataset/,
      );
      writeFileSync(path, "[1]");
      expect(() => loadDataset(path)).toThrow(/not a JSON object/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const backend of backends) {
  describe.skipIf(!backend.enabled)(`geography import on '${backend.name}'`, () => {
    let core: CoreApp;
    let store: Persistence;
    beforeEach(async () => {
      ({ core, store } = await backend.make());
    });
    afterAll(async () => {
      await backend.close();
    });

    it("persists Arabic and English names, locale, time zone and provenance (D1, D4)", async () => {
      const report = await seedSaudiGeography(core.geography, "seed-1");
      expect(report.outcome).toBe("applied");
      expect(report.created).toEqual({ country: 1, regions: 13, governorates: 0, cities: 0, districts: 0 });
      expect(report.drift).toEqual([]);

      const country = await store.geography.getCountry("SA");
      expect(country).toMatchObject({
        name: SAUDI_GEOGRAPHY.country.name_ar,
        name_en: "Saudi Arabia",
        default_currency: "SAR",
        default_locale: "ar-SA",
        default_timezone: "Asia/Riyadh",
        source_import_id: report.import_id,
      });
      const regions = await store.geography.listRegions("SA");
      expect(regions.map((r) => [r.code, r.name, r.name_en])).toEqual(
        SAUDI_REGIONS.map((r) => [r.code, r.name_ar, r.name_en]),
      );
      expect(regions.every((r) => r.source_import_id === report.import_id)).toBe(true);

      const record = await store.geography.getImport(report.import_id!);
      expect(record).toMatchObject({
        dataset: "sa.regions",
        dataset_version: SAUDI_GEOGRAPHY.version,
        source: "ISO 3166-2:SA",
        source_edition: SAUDI_GEOGRAPHY.provenance.edition,
        retrieved_on: SAUDI_GEOGRAPHY.provenance.edition,
        licence: null,
        test_only: false,
        outcome: "applied",
        content_sha256: datasetSha256(registryDataset()),
        correlation_id: "seed-1",
        imported_at: START.toISOString(),
      });
      expect((record!.report as { created: unknown }).created).toEqual(report.created);
      // The registry carries no cities, and the import invents none.
      expect(await store.geography.listCountryCities("SA")).toEqual([]);
    });

    it("re-running is 'unchanged', writes nothing, and is still recorded", async () => {
      const first = await seedSaudiGeography(core.geography, "seed-1");
      const before = await store.geography.listRegions("SA");
      const second = await seedSaudiGeography(core.geography, "seed-2");
      expect(second.outcome).toBe("unchanged");
      expect(second.fills).toEqual([]);
      expect(await store.geography.listRegions("SA")).toEqual(before);
      expect((await store.geography.getCountry("SA"))?.source_import_id).toBe(first.import_id);
      const imports = await store.geography.listImports("sa.regions");
      expect(imports.map((i) => i.outcome).sort()).toEqual(["applied", "unchanged"]);
    });

    it("fills the English names an Arabic-only seed left null, without touching Arabic", async () => {
      // What main at 743920c wrote: Arabic names only.
      await core.geography.registerCountry({
        country_code: "SA",
        name: SAUDI_GEOGRAPHY.country.name_ar,
        default_currency: "SAR",
        correlation_id: "old",
      });
      for (const region of SAUDI_REGIONS) {
        await core.geography.addRegion({ country_code: "SA", code: region.code, name: region.name_ar, correlation_id: "old" });
      }
      const ids = (await store.geography.listRegions("SA")).map((r) => r.region_id);
      expect((await store.geography.listRegions("SA")).every((r) => r.name_en === null)).toBe(true);

      const report = await seedSaudiGeography(core.geography, "backfill");
      expect(report.outcome).toBe("applied");
      expect(report.created).toEqual({ country: 0, regions: 0, governorates: 0, cities: 0, districts: 0 });
      expect(report.fills).toHaveLength(3 + 13);
      const regions = await store.geography.listRegions("SA");
      expect(regions.map((r) => r.region_id)).toEqual(ids);
      expect(regions.map((r) => [r.name, r.name_en])).toEqual(SAUDI_REGIONS.map((r) => [r.name_ar, r.name_en]));
      expect(regions.every((r) => r.source_import_id === report.import_id)).toBe(true);
      expect(await store.geography.getCountry("SA")).toMatchObject({ name_en: "Saudi Arabia", default_timezone: "Asia/Riyadh" });
    });

    it("refuses a re-seed over an edited name, changes nothing, and reports the drift (D2)", async () => {
      await seedSaudiGeography(core.geography, "seed-1");
      // An administrator renames the country through v1.
      await core.geography.registerCountry({ country_code: "SA", name: "EDITED", default_currency: "SAR", correlation_id: "edit" });
      const beforeRegions = await store.geography.listRegions("SA");

      const report = await seedSaudiGeography(core.geography, "seed-2");
      expect(report.outcome).toBe("refused");
      expect(report.drift).toEqual([
        {
          entity: "country",
          key: "SA",
          field: "name",
          stored: "EDITED",
          incoming: SAUDI_GEOGRAPHY.country.name_ar,
          reason: "name differs",
        },
      ]);
      expect((await store.geography.getCountry("SA"))?.name).toBe("EDITED");
      expect(await store.geography.listRegions("SA")).toEqual(beforeRegions);
      const refused = await store.geography.getImport(report.import_id!);
      expect(refused?.outcome).toBe("refused");
      expect((refused!.report as { drift: unknown[] }).drift).toHaveLength(1);
    });

    it("refuses the whole import when one stored English name differs, writing no part of it", async () => {
      await core.geography.registerCountry({ country_code: "SA", name: SAUDI_GEOGRAPHY.country.name_ar, default_currency: "SAR", correlation_id: "c" });
      for (const region of SAUDI_REGIONS) {
        await core.geography.addRegion({ country_code: "SA", code: region.code, name: region.name_ar, correlation_id: "c" });
      }
      // A hand-recorded import gave SA-01 a different English name.
      const manual = "00000000-0000-4000-8000-00000000abcd";
      await store.geography.insertImport(
        {
          import_id: manual,
          dataset: "manual",
          dataset_version: "1",
          source: "operator",
          source_edition: "1",
          source_url: null,
          licence: null,
          retrieved_on: "2026-12-13",
          content_sha256: "0".repeat(64),
          test_only: true,
          outcome: "applied",
          report: {},
          correlation_id: "manual",
          imported_at: START.toISOString(),
        },
        NO_SCOPE,
      );
      const riyadh = (await store.geography.listRegions("SA")).find((r) => r.code === "SA-01")!;
      expect(await store.geography.fillRegion(riyadh.region_id, "Ar-Riyad", manual, NO_SCOPE)).toBe(true);

      const report = await seedSaudiGeography(core.geography, "seed");
      expect(report.outcome).toBe("refused");
      expect(report.drift).toEqual([
        { entity: "region", key: "SA-01", field: "name_en", stored: "Ar-Riyad", incoming: "Riyadh", reason: "name_en differs" },
      ]);
      // The other twelve fills and the country fill were planned but none ran.
      expect(report.fills.length).toBe(3 + 12);
      const regions = await store.geography.listRegions("SA");
      expect(regions.filter((r) => r.name_en !== null).map((r) => r.code)).toEqual(["SA-01"]);
      expect((await store.geography.getCountry("SA"))?.name_en).toBeNull();
    });

    it("imports the fictional city/district fixture with codes, legacy codes and coordinate sources", async () => {
      const report = await core.geography.importDataset(fixture(), { correlation_id: "fx" });
      expect(report.outcome).toBe("applied");
      expect(report.test_only).toBe(true);
      expect(report.created).toEqual({ country: 1, regions: 13, governorates: 0, cities: 2, districts: 2 });
      const cities = await store.geography.listCountryCities("SA");
      const one = cities.find((c) => c.city_code === "TEST-C-0001")!;
      expect(one).toMatchObject({
        name: "مدينة الاختبار الأولى",
        name_en: "Test City One",
        legacy_codes: ["TEST-C-OLD-0001"],
        coordinate_source: "fictional test coordinate",
        latitude: 24.5,
        longitude: 46.5,
        source_import_id: report.import_id,
      });
      expect(cities.find((c) => c.city_code === "TEST-C-0002")?.name_en).toBeNull();
      const districts = await core.geography.districts(one.city_id);
      expect(districts.map((d) => [d.code, d.name_en])).toEqual([
        ["TEST-D-01", "Test District A"],
        ["TEST-D-02", null],
      ]);
      expect((await store.geography.getImport(report.import_id!))?.test_only).toBe(true);
      expect((await core.geography.importDataset(fixture(), { correlation_id: "fx2" })).outcome).toBe("unchanged");
    });

    it("appends a newly retired code, and refuses moved coordinates, recodes and dropped legacy codes", async () => {
      await core.geography.importDataset(fixture(), { correlation_id: "fx" });
      const base = fixture();
      const [c1, c2] = [base.cities[0]!, base.cities[1]!];
      const withRetired = { ...base, cities: [c1, { ...c2, legacy_codes: ["TEST-C-OLD-0002"] }] };
      const appended = await core.geography.importDataset(withRetired, { correlation_id: "fx-legacy" });
      expect(appended.outcome).toBe("applied");
      expect(appended.fills).toEqual([{ entity: "city", key: "TEST-C-0002", field: "legacy_codes", value: ["TEST-C-OLD-0002"] }]);
      const two = (await store.geography.listCountryCities("SA")).find((c) => c.city_code === "TEST-C-0002")!;
      expect(two.legacy_codes).toEqual(["TEST-C-OLD-0002"]);

      const moved = { ...withRetired, cities: [{ ...c1, latitude: 24.6 }, withRetired.cities[1]!] };
      const movedReport = await core.geography.importDataset(moved, { correlation_id: "fx-moved" });
      expect(movedReport.outcome).toBe("refused");
      expect(movedReport.drift.map((d) => d.field)).toContain("coordinates");

      const dropped = fixture(); // lists no legacy code for city 2 any more
      const droppedReport = await core.geography.importDataset(dropped, { correlation_id: "fx-drop" });
      expect(droppedReport.outcome).toBe("refused");
      expect(droppedReport.drift[0]?.reason).toMatch(/append-only/);

      // The source retires TEST-C-0002 and issues TEST-C-0003 for the same place.
      const recoded = { ...base, cities: [c1, { ...c2, city_code: "TEST-C-0003", legacy_codes: ["TEST-C-0002"] }] };
      const recodedReport = await core.geography.importDataset(recoded, { correlation_id: "fx-recode" });
      expect(recodedReport.outcome).toBe("refused");
      expect(recodedReport.drift.map((d) => d.reason).join("\n")).toMatch(/recode/);

      // Nothing of the refused imports reached storage.
      const after = await store.geography.listCountryCities("SA");
      expect(after.map((c) => c.city_code).sort()).toEqual(["TEST-C-0001", "TEST-C-0002"]);
      expect(after.find((c) => c.city_code === "TEST-C-0001")?.latitude).toBe(24.5);
    });

    it("imports fictional governorates, places a city in one, and stores a district point", async () => {
      const report = await core.geography.importDataset(governorateFixture(), { correlation_id: "gov" });
      expect(report.outcome).toBe("applied");
      expect(report.created).toEqual({ country: 1, regions: 13, governorates: 2, cities: 2, districts: 2 });
      const governorates = await core.geography.governorates("SA");
      expect(governorates.map((g) => [g.code, g.name, g.name_en, g.status])).toEqual([
        ["TEST-G-01", "محافظة الاختبار الأولى", "Test Governorate One", "active"],
        ["TEST-G-02", "محافظة الاختبار الثانية", null, "active"],
      ]);
      const regions = await store.geography.listRegions("SA");
      const byCode = new Map(regions.map((r) => [r.code, r.region_id]));
      expect(governorates[0]!.region_id).toBe(byCode.get("SA-01"));
      expect(governorates[1]!.region_id).toBe(byCode.get("SA-02"));
      expect(governorates.every((g) => g.source_import_id === report.import_id)).toBe(true);
      const cities = await store.geography.listCountryCities("SA");
      const one = cities.find((c) => c.city_code === "TEST-C-0001")!;
      expect(one.governorate_id).toBe(governorates[0]!.governorate_id);
      expect(cities.find((c) => c.city_code === "TEST-C-0002")?.governorate_id).toBeNull();
      const districts = await core.geography.districts(one.city_id);
      expect(districts.map((d) => [d.code, d.latitude, d.longitude, d.coordinate_source])).toEqual([
        ["TEST-D-01", 24.51, 46.51, "fictional test coordinate"],
        ["TEST-D-02", null, null, null],
      ]);
      expect((await core.geography.importDataset(governorateFixture(), { correlation_id: "gov2" })).outcome).toBe("unchanged");
    });

    it("upgrades a pre-governorate import: fills governorates and district points once, never overwrites", async () => {
      await core.geography.importDataset(fixture(), { correlation_id: "old" });
      const upgraded = await core.geography.importDataset(governorateFixture(), { correlation_id: "upgrade" });
      expect(upgraded.outcome).toBe("applied");
      expect(upgraded.created).toMatchObject({ governorates: 2, cities: 0, districts: 0 });
      expect(upgraded.fills.map((f) => `${f.entity}:${f.key}:${f.field}`).sort()).toEqual([
        "city:TEST-C-0001:governorate_code",
        "district:TEST-C-0001/TEST-D-01:coordinates",
      ]);
      const one = (await store.geography.listCountryCities("SA")).find((c) => c.city_code === "TEST-C-0001")!;
      expect(one.governorate_id).not.toBeNull();
      // A dataset without governorates says nothing about them: no drift, no change.
      expect((await core.geography.importDataset(fixture(), { correlation_id: "old-again" })).outcome).toBe("unchanged");
    });

    it("refuses a renamed or moved governorate, a city moved between governorates, and a moved district point", async () => {
      await core.geography.importDataset(governorateFixture(), { correlation_id: "gov" });
      const base = governorateFixture();
      const [g1, g2] = [base.governorates![0]!, base.governorates![1]!];
      const attempts: [string, GeographyDataset, string][] = [
        ["rename", { ...base, governorates: [{ ...g1, name_ar: "اسم آخر" }, g2] }, "name"],
        ["english rename", { ...base, governorates: [{ ...g1, name_en: "Other" }, g2] }, "name_en"],
        ["region move", { ...base, governorates: [g1, { ...g2, region_code: "SA-03" }] }, "region_code"],
        ["city move", { ...base, governorates: [g1, { ...g2, region_code: "SA-01" }], cities: [{ ...base.cities[0]!, governorate_code: "TEST-G-02" }, base.cities[1]!] }, "governorate_code"],
        ["point move", { ...base, districts: [{ ...base.districts[0]!, latitude: 24.52 }, base.districts[1]!] }, "coordinates"],
      ];
      for (const [what, dataset, field] of attempts) {
        const report = await core.geography.importDataset(dataset, { correlation_id: what });
        expect(report.outcome, what).toBe("refused");
        expect(report.drift.map((d) => d.field), what).toContain(field);
      }
      // Nothing of the refused imports reached storage.
      const governorates = await core.geography.governorates("SA");
      expect(governorates.map((g) => [g.code, g.name, g.name_en])).toEqual([
        ["TEST-G-01", "محافظة الاختبار الأولى", "Test Governorate One"],
        ["TEST-G-02", "محافظة الاختبار الثانية", null],
      ]);
      const one = (await store.geography.listCountryCities("SA")).find((c) => c.city_code === "TEST-C-0001")!;
      expect(one.governorate_id).toBe(governorates[0]!.governorate_id);
      expect((await core.geography.districts(one.city_id))[0]?.latitude).toBe(24.51);
    });

    it("reports a stored governorate the source no longer lists, without deleting it", async () => {
      await core.geography.importDataset(governorateFixture(), { correlation_id: "gov" });
      const base = governorateFixture();
      const report = await core.geography.importDataset({ ...base, governorates: [base.governorates![0]!] }, { correlation_id: "fewer" });
      expect(report.absent_from_source).toContainEqual({ entity: "governorate", key: "TEST-G-02" });
      expect(await core.geography.governorates("SA")).toHaveLength(2);
    });

    it("refuses to link a hand-entered city to a source code on its own", async () => {
      await seedSaudiGeography(core.geography, "seed");
      const riyadh = (await store.geography.listRegions("SA")).find((r) => r.code === "SA-01")!;
      await core.geography.addCity({ region_id: riyadh.region_id, name: "مدينة الاختبار الأولى", latitude: 24.5, longitude: 46.5, correlation_id: "hand" });
      const report = await core.geography.importDataset(fixture(), { correlation_id: "fx" });
      expect(report.outcome).toBe("refused");
      expect(report.drift[0]?.reason).toMatch(/hand-entered city/);
      expect(await store.geography.listCountryCities("SA")).toHaveLength(1);
    });

    it("dry-run reports the plan and writes nothing, not even the import record", async () => {
      const report = await seedSaudiGeography(core.geography, "dry", SAUDI_GEOGRAPHY, { dry_run: true });
      expect(report).toMatchObject({ outcome: "applied", dry_run: true, import_id: null });
      expect(await store.geography.getCountry("SA")).toBeUndefined();
      expect(await store.geography.listImports()).toEqual([]);
    });

    it("refuses an invalid dataset before touching storage", async () => {
      const broken = { ...registryDataset(), regions: [] };
      await expect(core.geography.importDataset(broken, { correlation_id: "x" })).rejects.toThrow(/dataset is invalid/);
      expect(await store.geography.listImports()).toEqual([]);
    });

    it("guards fills: a column that is no longer null is never overwritten", async () => {
      const report = await seedSaudiGeography(core.geography, "seed");
      const region = (await store.geography.listRegions("SA"))[0]!;
      expect(await store.geography.fillRegion(region.region_id, "Other", report.import_id!, NO_SCOPE)).toBe(false);
      expect(await store.geography.fillCountry("SA", { name_en: "Other" }, report.import_id!, NO_SCOPE)).toBe(false);
      expect((await store.geography.listRegions("SA"))[0]?.name_en).toBe(region.name_en);
      expect((await store.geography.getCountry("SA"))?.name_en).toBe("Saudi Arabia");
    });

    it("the v1 country upsert leaves English name, locale and provenance in place", async () => {
      const report = await seedSaudiGeography(core.geography, "seed");
      const answer = await core.geography.registerCountry({ country_code: "SA", name: SAUDI_GEOGRAPHY.country.name_ar, default_currency: "SAR", correlation_id: "v1" });
      expect(answer).toMatchObject({ name_en: "Saudi Arabia", default_locale: "ar-SA", source_import_id: report.import_id });
    });

    it("enforces unique city codes per country and district codes per city in storage", async () => {
      await core.geography.importDataset(fixture(), { correlation_id: "fx" });
      const [one] = await store.geography.listCountryCities("SA");
      await expect(
        store.geography.insertCity({ ...one!, city_id: "00000000-0000-4000-8000-0000000000c1", legacy_codes: [] }, NO_SCOPE),
      ).rejects.toThrow(/city_country_code_city_code_key/);
      const cityOne = (await store.geography.listCountryCities("SA")).find((c) => c.city_code === "TEST-C-0001")!;
      const [district] = await store.geography.listDistricts(cityOne.city_id);
      await expect(
        store.geography.insertDistrict({ ...district!, district_id: "00000000-0000-4000-8000-0000000000d1" }, NO_SCOPE),
      ).rejects.toThrow(/district_city_id_code_key/);
    });

    if (backend.name === "postgres") {
      it("the operator command exits 3 on drift against real Postgres and records the refusal", async () => {
        const lines: string[] = [];
        const open = () => ({ persistence: store, close: async () => {} });
        expect(await main([], { env: {}, open, write: (l) => lines.push(l) })).toBe(0);
        await core.geography.registerCountry({ country_code: "SA", name: "EDITED", default_currency: "SAR", correlation_id: "edit" });
        expect(await main([], { env: {}, open, write: (l) => lines.push(l) })).toBe(EXIT_REFUSED);
        const last = JSON.parse(lines.at(-1)!) as { outcome: string; level: string; drift: { field: string }[] };
        expect(last).toMatchObject({ outcome: "refused", level: "error" });
        expect(last.drift.map((d) => d.field)).toEqual(["name"]);
        const { rows } = await pool!.query<{ outcome: string; n: string }>(
          `select outcome, count(*)::text as n from geography_import group by outcome order by outcome`,
        );
        expect(rows).toEqual([
          { outcome: "applied", n: "1" },
          { outcome: "refused", n: "1" },
        ]);
      });

      it("the schema refuses what the importer refuses", async () => {
        await seedSaudiGeography(core.geography, "seed");
        const q = (sql: string) => pool!.query(sql);
        await expect(q(`update region set name_en = '  ' where code = 'SA-01'`)).rejects.toThrow(/region_name_en_check/);
        await expect(q(`update country set default_timezone = 'UTC+3'`)).rejects.toThrow(/country_default_timezone_check/);
        await expect(q(`update country set default_locale = 'ar_SA'`)).rejects.toThrow(/country_default_locale_check/);
        await expect(
          q(`update geography_import set content_sha256 = 'nothex'`),
        ).rejects.toThrow(/geography_import_content_sha256_check/);
      });
    }
  });
}
