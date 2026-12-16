import { describe, expect, it } from "vitest";
import { createCoreApp } from "../src/app.js";
import { FixedClock } from "../src/platform/clock.js";
import {
  SAUDI_GEOGRAPHY,
  SAUDI_REGIONS,
  registryProblems,
  type GeographyRegistry,
} from "../src/modules/geography/sa-registry.js";
import { seedSaudiGeography } from "../src/modules/geography/sa-seed.js";
import { CliUsageError, main, seedInto } from "../src/modules/geography/seed-cli.js";
import { memoryPersistence } from "../src/platform/persistence/backends.js";

function core() {
  return createCoreApp({ clock: new FixedClock() });
}

describe("Saudi geography registry", () => {
  it("carries the thirteen ISO 3166-2:SA regions with both names", () => {
    expect(SAUDI_REGIONS).toHaveLength(13);
    expect(SAUDI_REGIONS.map((region) => region.code)).toEqual([
      "SA-01",
      "SA-02",
      "SA-03",
      "SA-04",
      "SA-05",
      "SA-06",
      "SA-07",
      "SA-08",
      "SA-09",
      "SA-10",
      "SA-11",
      "SA-12",
      "SA-14",
    ]);
    for (const region of SAUDI_REGIONS) {
      expect(region.name_ar.trim()).not.toBe("");
      expect(region.name_en.trim()).not.toBe("");
    }
    expect(registryProblems(SAUDI_GEOGRAPHY)).toEqual([]);
  });

  it("refuses an inconsistent registry instead of writing it", () => {
    const duplicated: GeographyRegistry = {
      ...SAUDI_GEOGRAPHY,
      regions: [SAUDI_REGIONS[0]!, { ...SAUDI_REGIONS[0]!, name_en: "Duplicate" }],
    };
    expect(registryProblems(duplicated)).toContain("SA-01: duplicate region code");
    const broken: GeographyRegistry = {
      ...SAUDI_GEOGRAPHY,
      regions: [{ code: "SA-01", name_ar: "الرياض", name_en: "  " }],
    };
    expect(registryProblems(broken)).toContain("SA-01: English name is empty");
    return expect(seedSaudiGeography(core().geography, "c", broken)).rejects.toThrow(
      /inconsistent registry/,
    );
  });

  it("seeds the country and regions idempotently, and invents no cities", async () => {
    const app = core();
    const first = await seedSaudiGeography(app.geography, "seed-1");
    expect(first.outcome).toBe("applied");
    expect(first.created).toEqual({ country: 1, regions: 13, governorates: 0, cities: 0, districts: 0 });
    const country = (await app.geography.countries())[0];
    expect(country?.country_code).toBe("SA");
    expect(country?.default_currency).toBe("SAR");
    expect(country?.name_en).toBe("Saudi Arabia");
    const regions = await app.geography.regions("SA");
    expect(regions.map((region) => region.code)).toEqual(SAUDI_REGIONS.map((region) => region.code));
    expect(regions[0]?.name).toBe("الرياض");
    expect(regions[0]?.name_en).toBe("Riyadh");

    // A region the registry names is a region the reference data answers for.
    const second = await seedSaudiGeography(app.geography, "seed-2");
    expect(second.outcome).toBe("unchanged");
    expect(second.created).toEqual({ country: 0, regions: 0, governorates: 0, cities: 0, districts: 0 });
    expect(await app.geography.regions("SA")).toEqual(regions);

    // The registry deliberately carries no cities: seeding must not fabricate
    // any, and an empty list is the proof rather than an omission.
    const riyadh = regions.find((region) => region.code === "SA-01");
    expect(await app.geography.cities(riyadh!.region_id)).toEqual([]);
  });
});

describe("geography seed command", () => {
  it("reports what it created, then that nothing changed", async () => {
    const persistence = memoryPersistence(new FixedClock());
    const first: string[] = [];
    await seedInto(persistence, (line) => first.push(line));
    const firstReport = JSON.parse(first.join("\n")) as {
      outcome: string;
      created: { regions: number };
      provenance: { source: string; edition: string };
      content_sha256: string;
    };
    expect(firstReport.outcome).toBe("applied");
    expect(firstReport.created.regions).toBe(13);
    expect(firstReport.provenance.source).toBe("ISO 3166-2:SA");
    expect(firstReport.content_sha256).toMatch(/^[0-9a-f]{64}$/);

    const second: string[] = [];
    await seedInto(persistence, (line) => second.push(line));
    const secondReport = JSON.parse(second.join("\n")) as { outcome: string; content_sha256: string };
    expect(secondReport.outcome).toBe("unchanged");
    expect(secondReport.content_sha256).toBe(firstReport.content_sha256);
  });

  it("refuses the in-memory backend instead of reporting a seed that vanishes", async () => {
    await expect(
      main([], {
        env: {},
        open: () => ({ persistence: memoryPersistence(new FixedClock()), close: async () => {} }),
        write: () => {},
      }),
    ).rejects.toThrow(/in-memory backend/);
  });

  it("rejects unexpected arguments with a usage error", async () => {
    const failure = main(["--force"], { env: {}, write: () => {} });
    await expect(failure).rejects.toBeInstanceOf(CliUsageError);
    await expect(
      main(["--force"], { env: {}, write: () => {} }),
    ).rejects.toThrow(/unexpected argument: --force/);
  });
});
