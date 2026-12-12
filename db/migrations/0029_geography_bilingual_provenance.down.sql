-- WASLA CORE — migration 0029 down: drop bilingual names and provenance.
-- Drops exactly what 0029 added; `name` and every pre-0029 column are untouched.

BEGIN;

DROP TABLE IF EXISTS district;

ALTER TABLE service_area DROP COLUMN IF EXISTS name_en;

ALTER TABLE city DROP COLUMN IF EXISTS source_import_id;
ALTER TABLE city DROP COLUMN IF EXISTS coordinate_source;
ALTER TABLE city DROP COLUMN IF EXISTS legacy_codes;
ALTER TABLE city DROP CONSTRAINT IF EXISTS city_country_code_city_code_key;
ALTER TABLE city DROP COLUMN IF EXISTS city_code;
ALTER TABLE city DROP COLUMN IF EXISTS name_en;

ALTER TABLE region DROP COLUMN IF EXISTS source_import_id;
ALTER TABLE region DROP COLUMN IF EXISTS name_en;

ALTER TABLE country DROP COLUMN IF EXISTS source_import_id;
ALTER TABLE country DROP COLUMN IF EXISTS default_timezone;
ALTER TABLE country DROP COLUMN IF EXISTS default_locale;
ALTER TABLE country DROP COLUMN IF EXISTS name_en;

DROP TABLE IF EXISTS geography_import;

DELETE FROM schema_migrations WHERE version = '0029_geography_bilingual_provenance';

COMMIT;
