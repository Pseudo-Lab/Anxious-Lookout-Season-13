-- #124 B5: read-only row digests for every user table, one line per table: schema.table|rows|md5.
-- Used at the quiesce point (live) and on a restored candidate before grants are reapplied; the two
-- outputs must be identical. Run with: psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d <database> < this file
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format('SELECT %L, count(*), md5(coalesce(string_agg(x::text, E''\n'' ORDER BY x::text), '''')) FROM %I.%I x',
              n.nspname || '.' || c.relname, n.nspname, c.relname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\_%'
ORDER BY n.nspname, c.relname
\gexec
COMMIT;
