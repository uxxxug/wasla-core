-- WASLA CORE — migration 0029 down: drop the English city name
-- Drops exactly what 0029 added. The local name and coordinates are untouched.

BEGIN;

ALTER TABLE city DROP CONSTRAINT IF EXISTS city_name_en_check;
ALTER TABLE city DROP COLUMN IF EXISTS name_en;

DELETE FROM schema_migrations WHERE version = '0029_geography_city_name_en';

COMMIT;
