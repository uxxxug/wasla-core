-- WASLA CORE — migration 0031 down: drop the governorate tier and district points.
-- Drops exactly what 0031 added; every pre-0031 column is untouched.

BEGIN;

ALTER TABLE district DROP CONSTRAINT IF EXISTS district_coordinates_check;
ALTER TABLE district DROP COLUMN IF EXISTS coordinate_source;
ALTER TABLE district DROP COLUMN IF EXISTS longitude;
ALTER TABLE district DROP COLUMN IF EXISTS latitude;

DROP INDEX IF EXISTS city_governorate_idx;
ALTER TABLE city DROP COLUMN IF EXISTS governorate_id;

DROP TABLE IF EXISTS governorate;

DELETE FROM schema_migrations WHERE version = '0031_geography_governorate_tier';

COMMIT;
