-- Bilingual reference city names (ADR 0002).
--
-- The Saudi registry publishes an English name beside the Arabic one, and both
-- products show it to different audiences. `city.name` stays the local name so
-- every existing reader keeps its meaning; `name_en` is an optional companion,
-- nullable because a city may be registered before its English name is known
-- and because rows written before this migration have none. A present value
-- must be a real name, not whitespace.

BEGIN;

INSERT INTO schema_migrations (version) VALUES ('0029_geography_city_name_en');

ALTER TABLE city ADD COLUMN name_en text;
ALTER TABLE city ADD CONSTRAINT city_name_en_check
  CHECK (name_en IS NULL OR btrim(name_en) <> '');

COMMIT;
