-- Bilingual reference geography with recorded provenance (ADR 0002, ADR 0032).
--
-- Measured on main at 743920c: the Saudi registry carries an English name for
-- the country and all thirteen regions, and none of it reached the database —
-- `country`, `region`, `city` and `service_area` had a single `name` column and
-- the seeder passed only the Arabic name. The source, edition and content of
-- the snapshot a row came from were printed in a log line and then lost.
--
-- Everything here is additive and nullable (or NOT NULL with an explicit value
-- written by both stores), so every existing row and every v1 reader keeps its
-- meaning: `name` stays the official name in the country's own language.

BEGIN;

INSERT INTO schema_migrations (version) VALUES ('0029_geography_bilingual_provenance');

-- One row per import attempt, including refused ones. Inserted, never updated:
-- the ledger is how a later refresh can say what changed instead of guessing.
CREATE TABLE geography_import (
  import_id uuid PRIMARY KEY,
  dataset text NOT NULL CHECK (btrim(dataset) <> ''),
  dataset_version text NOT NULL CHECK (btrim(dataset_version) <> ''),
  source text NOT NULL CHECK (btrim(source) <> ''),
  source_edition text NOT NULL CHECK (btrim(source_edition) <> ''),
  source_url text,
  licence text,
  retrieved_on text NOT NULL CHECK (retrieved_on ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  test_only boolean NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('applied', 'unchanged', 'refused')),
  report jsonb NOT NULL,
  correlation_id text NOT NULL,
  imported_at timestamptz NOT NULL
);

ALTER TABLE country ADD COLUMN name_en text;
ALTER TABLE country ADD CONSTRAINT country_name_en_check
  CHECK (name_en IS NULL OR btrim(name_en) <> '');
ALTER TABLE country ADD COLUMN default_locale text;
ALTER TABLE country ADD CONSTRAINT country_default_locale_check
  CHECK (default_locale IS NULL OR default_locale ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$');
ALTER TABLE country ADD COLUMN default_timezone text;
ALTER TABLE country ADD CONSTRAINT country_default_timezone_check
  CHECK (default_timezone IS NULL OR default_timezone ~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)+$');
ALTER TABLE country ADD COLUMN source_import_id uuid REFERENCES geography_import(import_id);

ALTER TABLE region ADD COLUMN name_en text;
ALTER TABLE region ADD CONSTRAINT region_name_en_check
  CHECK (name_en IS NULL OR btrim(name_en) <> '');
ALTER TABLE region ADD COLUMN source_import_id uuid REFERENCES geography_import(import_id);

ALTER TABLE city ADD COLUMN name_en text;
ALTER TABLE city ADD CONSTRAINT city_name_en_check
  CHECK (name_en IS NULL OR btrim(name_en) <> '');
-- A code from the licensed source the city was imported from. Unique inside
-- the country when present; NULL for cities registered by hand.
ALTER TABLE city ADD COLUMN city_code text;
ALTER TABLE city ADD CONSTRAINT city_code_check
  CHECK (city_code IS NULL OR city_code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
ALTER TABLE city ADD CONSTRAINT city_country_code_city_code_key UNIQUE (country_code, city_code);
-- Codes the source has retired for this city. Append-only by policy; written
-- explicitly by both stores, so the default exists only to backfill.
ALTER TABLE city ADD COLUMN legacy_codes text[] NOT NULL DEFAULT '{}';
ALTER TABLE city ALTER COLUMN legacy_codes DROP DEFAULT;
-- Where the coordinates came from; NULL means "not recorded" (hand-entered).
ALTER TABLE city ADD COLUMN coordinate_source text;
ALTER TABLE city ADD CONSTRAINT city_coordinate_source_check
  CHECK (coordinate_source IS NULL OR btrim(coordinate_source) <> '');
ALTER TABLE city ADD COLUMN source_import_id uuid REFERENCES geography_import(import_id);

ALTER TABLE service_area ADD COLUMN name_en text;
ALTER TABLE service_area ADD CONSTRAINT service_area_name_en_check
  CHECK (name_en IS NULL OR btrim(name_en) <> '');

-- Districts (أحياء) of a city. Reference only, populated from a licensed
-- source by the importer; CORE ships none.
CREATE TABLE district (
  district_id uuid PRIMARY KEY,
  city_id uuid NOT NULL REFERENCES city(city_id),
  country_code char(2) NOT NULL REFERENCES country(country_code),
  code text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  name text NOT NULL CHECK (btrim(name) <> ''),
  name_en text CHECK (name_en IS NULL OR btrim(name_en) <> ''),
  status text NOT NULL CHECK (status IN ('active', 'inactive')),
  source_import_id uuid REFERENCES geography_import(import_id),
  UNIQUE (city_id, code)
);

-- Deny by default, like every CORE table: CORE's own role is the only reader.
ALTER TABLE geography_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE district ENABLE ROW LEVEL SECURITY;

INSERT INTO schema_migrations (version) VALUES ('0029_geography_bilingual_provenance')
ON CONFLICT (version) DO NOTHING;

COMMIT;
