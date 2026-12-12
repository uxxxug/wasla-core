-- Per-table fingerprint of every user table: row count and an order-independent
-- content hash (md5 over the sorted md5 of each row's text form). Read-only.
-- Used by backup.sh inside the dump's own snapshot, and by restore-verify.sh on
-- the restored database, so the two sides are computed by the same query.
-- Output: one line, a JSON array sorted by schema then table.
SELECT coalesce(json_agg(t ORDER BY t.schema, t.name), '[]'::json)
FROM (
  SELECT n.nspname AS schema,
         c.relname AS name,
         (xpath('/row/n/text()', x))[1]::text::bigint AS rows,
         coalesce((xpath('/row/h/text()', x))[1]::text, '') AS hash
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL query_to_xml(
    format(
      'select count(*) as n, md5(coalesce(string_agg(md5(r::text), '''' order by md5(r::text)), '''')) as h from %I.%I r',
      n.nspname, c.relname),
    false, true, '') AS x
  WHERE c.relkind = 'r'
    AND n.nspname NOT IN ('pg_catalog', 'information_schema')
    AND n.nspname NOT LIKE 'pg_toast%'
    AND n.nspname NOT LIKE 'pg_temp%'
) t;
