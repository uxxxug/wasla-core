-- Governorates (محافظات) and district centroids (ADR 0002, ADR 0032, ADR 0033).
--
-- Measured on main at 0453cb3: the reference model was country → region →
-- city → district. Saudi Arabia's second administrative tier — the governorate,
-- below the thirteen regions and above the towns and villages — had no table, so
-- a licensed source that groups cities by governorate (GASTAT publishes
-- statistics by governorate; SPL's city lookup names one) had nowhere to put
-- that fact. Districts carried no point at all.
--
-- Additive and nullable only. No row is written here: CORE ships no governorate
-- and no district, and only the importer may create them from a dated,
-- licensed snapshot. `city.governorate_id = NULL` means "no source has said";
-- every pre-0031 row and every v1 reader keeps its meaning.

BEGIN;

INSERT INTO schema_migrations (version) VALUES ('0031_geography_governorate_tier');

-- One governorate of a region, keyed by the source's code inside the country.
CREATE TABLE governorate (
  governorate_id uuid PRIMARY KEY,
  region_id uuid NOT NULL REFERENCES region(region_id),
  country_code char(2) NOT NULL REFERENCES country(country_code),
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  name_en text CHECK (name_en IS NULL OR btrim(name_en) <> ''),
  status text NOT NULL CHECK (status IN ('active', 'inactive')),
  source_import_id uuid REFERENCES geography_import(import_id),
  UNIQUE (country_code, code)
);
CREATE INDEX governorate_region_idx ON governorate (region_id);

-- Which governorate a city belongs to. Nullable: hand-entered cities and
-- cities from a source without the tier have none. That the governorate lies
-- in the city's own region is checked by the importer before any write.
ALTER TABLE city ADD COLUMN governorate_id uuid REFERENCES governorate(governorate_id);
CREATE INDEX city_governorate_idx ON city (governorate_id) WHERE governorate_id IS NOT NULL;

-- A district's reference point, from a named source, or nothing at all. The
-- exact origin is refused for the same reason the importer refuses it for a
-- city: it is what a missing value becomes after a careless conversion.
ALTER TABLE district ADD COLUMN latitude double precision;
ALTER TABLE district ADD COLUMN longitude double precision;
ALTER TABLE district ADD COLUMN coordinate_source text;
ALTER TABLE district ADD CONSTRAINT district_coordinates_check CHECK (
  (latitude IS NULL AND longitude IS NULL AND coordinate_source IS NULL)
  OR (
    latitude IS NOT NULL AND longitude IS NOT NULL AND coordinate_source IS NOT NULL
    AND latitude BETWEEN -90 AND 90
    AND longitude BETWEEN -180 AND 180
    AND NOT (latitude = 0 AND longitude = 0)
    AND btrim(coordinate_source) <> ''
  )
);

-- Deny by default, like every CORE table.
ALTER TABLE governorate ENABLE ROW LEVEL SECURITY;

COMMIT;
