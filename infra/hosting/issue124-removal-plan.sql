-- #124 B5: what 0012_remove_chatbot will remove, read only (REMOVE-CHATBOT.md ⓪4, ③6, and the recount right
-- before the 0012 Job, which must be byte-identical to the one the gate approved).
-- Run with: psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d <database> < this file
\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'marker|' || version_num FROM research.alembic_version;
SELECT 'count|research.conversations|' || count(*) FROM research.conversations;
SELECT 'count|research.document_proposals|' || count(*) FROM research.document_proposals;
SELECT 'count|research.post_proposals|' || count(*) FROM research.post_proposals;
SELECT 'count|research.post_markdown_backups(post_proposals)|' || count(*)
  FROM research.post_markdown_backups WHERE storage_table = 'post_proposals';
SELECT 'schema|' || n.nspname::text || '|owner=' || pg_get_userbyid(n.nspowner)::text
  FROM pg_namespace n
 WHERE n.nspname IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout') ORDER BY 1;
SELECT 'role|' || rolname::text || '|login=' || rolcanlogin::text || '|super=' || rolsuper::text
       || '|createrole=' || rolcreaterole::text || '|createdb=' || rolcreatedb::text
       || '|replication=' || rolreplication::text || '|bypassrls=' || rolbypassrls::text
  FROM pg_roles
 WHERE rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer') ORDER BY 1;
SELECT 'member|' || r.rolname::text || '|' || m.rolname::text || '|login=' || m.rolcanlogin::text
  FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
 WHERE r.rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
    OR m.rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
 ORDER BY 1;
-- One statement, so every line below comes from one snapshot and one set of CTEs. Each line starts with
-- "reviewed|" or "remaining|"; the last two lines are "total|remaining|N" and "total|reviewed|N". The gate needs
-- "total|remaining|0". Reviewed means exactly what db/research_0012_remove_chatbot.sql removes:
--   object|  every object in a runner schema: the 11 tables 0012 drops, their indexes and the one function it drops
--            are reviewed; anything else there makes its DROP SCHEMA ... RESTRICT fail.
--   depender|  always remaining: an object 0012 does not remove (any schema) that depends, normally or
--            automatically, on one it removes: a foreign key, view, default, function or column type on a dropped
--            table, a runner object or their types. 0012's RESTRICT drops fail on it.
--   dep|     every pg_shdepend row on the three roles (per database, role, type, class, object, with a count):
--            ACL or owner rows on runner-schema objects or the three dropped research tables, and ACL rows on the
--            four objects 0012 revokes from. Another database, shared objects, default privileges, policies:
--            remaining.
--   acl|     every privilege the three roles hold here (aclexplode of table, column, schema, function, type,
--            default and database ACLs), so a privilege added to a reviewed object changes this output.
--            Reviewed: anything on runner-schema objects or the dropped tables, and exactly 0012's revokes:
--            controller and observer: SELECT on auth.accounts, UPDATE (updated_at) on it, USAGE on schema auth;
--            observer: SELECT (token_hash, account_id, expires_at) on auth.sessions, USAGE on schema research.
--            Grant options, other privileges or columns on those objects: remaining.
WITH roles AS (
  SELECT oid, rolname::text AS role FROM pg_roles
   WHERE rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
), runner_schemas AS (
  SELECT oid FROM pg_namespace
   WHERE nspname IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout')
), dropped_tables AS (
  SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relkind = 'r'
     AND (n.nspname::text || '.' || c.relname::text) IN (
       'runner_rollout.targets', 'runner_rollout.owners', 'runner_termination.stops', 'runner_termination.entries',
       'runner_bindings.bindings', 'runner_bindings.resources', 'runner_runtime.schema_version',
       'runner_runtime.registry', 'runner_runtime.entry_receipts', 'runner_runtime.admissions',
       'runner_runtime.outbox', 'research.conversations', 'research.document_proposals', 'research.post_proposals')
), objects AS (
  SELECT CASE
           WHEN c.oid IN (SELECT oid FROM dropped_tables) THEN 'reviewed'
           WHEN c.relkind IN ('i', 'I') AND EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid = c.oid
                                                    AND i.indrelid IN (SELECT oid FROM dropped_tables)) THEN 'reviewed'
           ELSE 'remaining'
         END AS kind,
         'object|' || n.nspname::text || '.' || c.relname::text || '|relkind=' || c.relkind::text AS line
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relnamespace IN (SELECT oid FROM runner_schemas)
  UNION ALL
  SELECT CASE
           WHEN n.nspname = 'runner_rollout' AND p.proname = 'move_image'
                AND p.oid = to_regprocedure('runner_rollout.move_image(uuid,uuid,jsonb,text)') THEN 'reviewed'
           ELSE 'remaining'
         END,
         'object|' || n.nspname::text || '.' || p.proname::text || '|function(' || pg_get_function_identity_arguments(p.oid) || ')'
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE p.pronamespace IN (SELECT oid FROM runner_schemas)
  UNION ALL
  -- Standalone types only: a table's row type and its array type go with the table.
  SELECT 'remaining'::text, 'object|' || n.nspname::text || '.' || t.typname::text || '|type=' || t.typtype::text
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE t.typnamespace IN (SELECT oid FROM runner_schemas) AND t.typrelid = 0
     AND NOT EXISTS (SELECT 1 FROM pg_type e WHERE e.oid = t.typelem AND e.typrelid <> 0)
), drop_classes AS (
  -- Every relation 0012 removes: the dropped tables and everything in a runner schema (their indexes, TOAST
  -- tables and sequences; anything else there is already a remaining object line).
  SELECT c.oid FROM pg_class c
   WHERE c.oid IN (SELECT oid FROM dropped_tables) OR c.relnamespace IN (SELECT oid FROM runner_schemas)
      OR c.oid IN (SELECT t.reltoastrelid FROM pg_class t WHERE t.oid IN (SELECT oid FROM dropped_tables))
      -- indexes of the dropped tables and of their TOAST tables (the TOAST index depends on chunk_id, chunk_seq)
      OR c.oid IN (SELECT i.indexrelid FROM pg_index i
                    WHERE i.indrelid IN (SELECT oid FROM dropped_tables)
                       OR i.indrelid IN (SELECT t.reltoastrelid FROM pg_class t
                                          WHERE t.oid IN (SELECT oid FROM dropped_tables) AND t.reltoastrelid <> 0))
      -- sequences owned by a dropped table's column (serial: automatic, identity: internal) go with it
      OR (c.relkind = 'S' AND c.oid IN (SELECT d.objid FROM pg_depend d
                                         WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_class'::regclass
                                           AND d.refobjid IN (SELECT oid FROM dropped_tables) AND d.deptype IN ('a', 'i')))
), drop_types AS (
  SELECT t.oid FROM pg_type t
   WHERE t.typnamespace IN (SELECT oid FROM runner_schemas) OR t.typrelid IN (SELECT oid FROM drop_classes)
      OR t.typelem IN (SELECT e.oid FROM pg_type e WHERE e.typrelid IN (SELECT oid FROM drop_classes))
), drop_refs AS (
  SELECT 'pg_class'::regclass AS classid, oid FROM drop_classes
  UNION ALL SELECT 'pg_type'::regclass, oid FROM drop_types
  UNION ALL SELECT 'pg_namespace'::regclass, oid FROM runner_schemas
  UNION ALL SELECT 'pg_proc'::regclass, p.oid FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM runner_schemas)
), dependers AS (
  -- pg_depend rows (normal or automatic) from an object that 0012 does not remove onto one it removes. 0012's
  -- RESTRICT drops fail on a normal one (an outside foreign key, view, default, function, column type, ...); an
  -- automatic one would vanish with it. Either is unreviewed. Objects of a removed relation (its constraints,
  -- rules, triggers, defaults, policies) and of a runner schema are part of the removal.
  SELECT d.deptype::text AS deptype,
         pg_describe_object(d.classid, d.objid, d.objsubid) AS dependent,
         pg_describe_object(d.refclassid, d.refobjid, d.refobjsubid) AS target
    FROM pg_depend d
    JOIN drop_refs r ON r.classid = d.refclassid AND r.oid = d.refobjid
   WHERE d.deptype IN ('n', 'a')
     AND NOT CASE d.classid
       WHEN 'pg_class'::regclass THEN d.objid IN (SELECT oid FROM drop_classes)
       WHEN 'pg_type'::regclass THEN d.objid IN (SELECT oid FROM drop_types)
       WHEN 'pg_proc'::regclass THEN EXISTS (SELECT 1 FROM pg_proc p WHERE p.oid = d.objid
                                            AND p.pronamespace IN (SELECT oid FROM runner_schemas))
       WHEN 'pg_constraint'::regclass THEN EXISTS (SELECT 1 FROM pg_constraint k WHERE k.oid = d.objid
                                                  AND (k.conrelid IN (SELECT oid FROM drop_classes)
                                                       OR k.contypid IN (SELECT oid FROM drop_types)
                                                       OR (k.conrelid = 0 AND k.connamespace IN (SELECT oid FROM runner_schemas))))
       WHEN 'pg_rewrite'::regclass THEN EXISTS (SELECT 1 FROM pg_rewrite w WHERE w.oid = d.objid
                                               AND w.ev_class IN (SELECT oid FROM drop_classes))
       WHEN 'pg_trigger'::regclass THEN EXISTS (SELECT 1 FROM pg_trigger g WHERE g.oid = d.objid
                                               AND g.tgrelid IN (SELECT oid FROM drop_classes))
       WHEN 'pg_attrdef'::regclass THEN EXISTS (SELECT 1 FROM pg_attrdef a WHERE a.oid = d.objid
                                               AND a.adrelid IN (SELECT oid FROM drop_classes))
       WHEN 'pg_policy'::regclass THEN EXISTS (SELECT 1 FROM pg_policy o WHERE o.oid = d.objid
                                              AND o.polrelid IN (SELECT oid FROM drop_classes))
       ELSE false
     END
), deps AS (

  SELECT coalesce(d.datname::text, '(shared)') AS db, r.role, s.deptype::text AS deptype,
         s.classid::regclass::text AS class,
         CASE
           WHEN s.dbid <> (SELECT oid FROM pg_database WHERE datname = current_database()) THEN NULL
           WHEN s.classid = 'pg_namespace'::regclass THEN
             (SELECT x.nspname::text FROM pg_namespace x WHERE x.oid = s.objid)
           WHEN s.classid = 'pg_class'::regclass THEN
             (SELECT n.nspname::text || '.' || c.relname::text
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = s.objid)
           WHEN s.classid = 'pg_proc'::regclass THEN
             (SELECT n.nspname::text || '.' || p.proname::text
                FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = s.objid)
           WHEN s.classid = 'pg_type'::regclass THEN
             (SELECT n.nspname::text || '.' || t.typname::text
                FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = s.objid)
         END AS object
    FROM pg_shdepend s
    JOIN roles r ON s.refclassid = 'pg_authid'::regclass AND r.oid = s.refobjid
    LEFT JOIN pg_database d ON d.oid = s.dbid
), dep_kinds AS (
  SELECT db, role, deptype, class, object,
         CASE
           WHEN object IS NULL OR deptype NOT IN ('a', 'o') THEN 'remaining'
           WHEN split_part(object, '.', 1) IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout')
             THEN 'reviewed'
           WHEN class = 'pg_class' AND object IN ('research.conversations', 'research.document_proposals', 'research.post_proposals')
             THEN 'reviewed'
           WHEN deptype = 'a' AND role IN ('anxious_runner_controller', 'anxious_runner_observer')
                AND ((class = 'pg_class' AND object = 'auth.accounts') OR (class = 'pg_namespace' AND object = 'auth'))
             THEN 'reviewed'
           WHEN deptype = 'a' AND role = 'anxious_runner_observer'
                AND ((class = 'pg_class' AND object = 'auth.sessions') OR (class = 'pg_namespace' AND object = 'research'))
             THEN 'reviewed'
           ELSE 'remaining'
         END AS kind
    FROM deps
), acls AS (
  SELECT 'relation'::text AS objtype, n.nspname::text AS schema, c.relname::text AS name, '-'::text AS col,
         a.grantee, a.grantor, a.privilege_type::text AS priv, a.is_grantable
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace CROSS JOIN LATERAL aclexplode(c.relacl) a
   WHERE c.relacl IS NOT NULL
  UNION ALL
  SELECT 'column'::text, n.nspname::text, c.relname::text, att.attname::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL aclexplode(att.attacl) a
   WHERE att.attacl IS NOT NULL AND att.attnum > 0 AND NOT att.attisdropped
  UNION ALL
  SELECT 'schema'::text, n.nspname::text, n.nspname::text, '-'::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
   WHERE n.nspacl IS NOT NULL
  UNION ALL
  SELECT 'function'::text, n.nspname::text, p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')', '-'::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace CROSS JOIN LATERAL aclexplode(p.proacl) a
   WHERE p.proacl IS NOT NULL
  UNION ALL
  SELECT 'type'::text, n.nspname::text, t.typname::text, '-'::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace CROSS JOIN LATERAL aclexplode(t.typacl) a
   WHERE t.typacl IS NOT NULL
  UNION ALL
  SELECT 'default:' || d.defaclobjtype::text, coalesce(n.nspname::text, '-'), '-'::text, '-'::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
         CROSS JOIN LATERAL aclexplode(d.defaclacl) a
  UNION ALL
  SELECT 'database'::text, '-'::text, d.datname::text, '-'::text,
         a.grantee, a.grantor, a.privilege_type::text, a.is_grantable
    FROM pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) a
   WHERE d.datacl IS NOT NULL
), acl_kinds AS (
  SELECT r.role, x.objtype, x.schema, x.name, x.col, x.priv, x.is_grantable,
         pg_get_userbyid(x.grantor)::text AS grantor,
         CASE
           WHEN x.objtype IN ('relation', 'column', 'schema', 'function', 'type')
                AND x.schema IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout')
             THEN 'reviewed'
           WHEN x.objtype IN ('relation', 'column') AND x.schema = 'research'
                AND x.name IN ('conversations', 'document_proposals', 'post_proposals')
             THEN 'reviewed'
           WHEN x.is_grantable THEN 'remaining'
           WHEN r.role IN ('anxious_runner_controller', 'anxious_runner_observer') AND x.schema = 'auth' AND (
                  (x.objtype = 'relation' AND x.name = 'accounts' AND x.priv = 'SELECT')
               OR (x.objtype = 'column' AND x.name = 'accounts' AND x.col = 'updated_at' AND x.priv = 'UPDATE')
               OR (x.objtype = 'schema' AND x.name = 'auth' AND x.priv = 'USAGE'))
             THEN 'reviewed'
           WHEN r.role = 'anxious_runner_observer' AND (
                  (x.objtype = 'column' AND x.schema = 'auth' AND x.name = 'sessions'
                   AND x.col IN ('token_hash', 'account_id', 'expires_at') AND x.priv = 'SELECT')
               OR (x.objtype = 'schema' AND x.name = 'research' AND x.priv = 'USAGE'))
             THEN 'reviewed'
           ELSE 'remaining'
         END AS kind
    FROM acls x JOIN roles r ON r.oid = x.grantee
), lines AS (
  SELECT kind, line FROM objects
  UNION ALL
  SELECT 'remaining'::text, 'depender|' || dependent || '|on|' || target || '|deptype=' || deptype FROM dependers
  UNION ALL
  SELECT kind, 'dep|' || db || '|' || role || '|' || deptype || '|' || class || '|'
               || coalesce(object, '(other database or shared)') || '|' || count(*)
    FROM dep_kinds GROUP BY kind, db, role, deptype, class, object
  UNION ALL
  SELECT kind, 'acl|' || role || '|' || objtype || '|' || schema || '.' || name || '|' || col || '|' || priv
               || '|grantable=' || is_grantable::text || '|grantor=' || grantor
    FROM acl_kinds
)
SELECT kind || '|' || line FROM lines
UNION ALL
SELECT 'total|' || k.kind || '|' || (SELECT count(*) FROM lines l WHERE l.kind = k.kind)
  FROM (VALUES ('remaining'::text), ('reviewed'::text)) AS k(kind)
ORDER BY 1;
COMMIT;
