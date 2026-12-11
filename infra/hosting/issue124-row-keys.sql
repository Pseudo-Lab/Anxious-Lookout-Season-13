-- #124 B5: read-only row keys for the loss review after an incident (REMOVE-CHATBOT.md "Incident after 0012").
-- One line per row of every user table: schema.table|md5(primary key)|md5(row). A table without a primary key is
-- keyed by its whole row. `python3 -I -B backend/ops/issue124_candidate.py rowdiff BEFORE AFTER` compares two
-- outputs (the restore pair and the failed state) and counts rows added / removed / changed per table, including
-- deletions and changes that leave no timestamp. Only hashes leave the database.
-- Run with: psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d <database> < this file
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT format('SELECT %L || ''|'' || md5(json_build_array(%s)::text) || ''|'' || md5(x::text) FROM %I.%I x',
              n.nspname || '.' || c.relname,
              coalesce((SELECT string_agg(format('x.%I', a.attname), ', ' ORDER BY array_position(i.indkey::int2[], a.attnum))
                          FROM pg_index i
                          JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey::int2[])
                         WHERE i.indrelid = c.oid AND i.indisprimary),
                       'x::text'),
              n.nspname, c.relname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind = 'r'
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\_%'
ORDER BY n.nspname, c.relname
\gexec
COMMIT;
