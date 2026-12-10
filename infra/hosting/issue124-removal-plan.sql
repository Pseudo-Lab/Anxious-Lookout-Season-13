\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT 'marker|' || version_num FROM research.alembic_version;
SELECT 'count|research.conversations|' || count(*) FROM research.conversations;
SELECT 'count|research.document_proposals|' || count(*) FROM research.document_proposals;
SELECT 'count|research.post_proposals|' || count(*) FROM research.post_proposals;
SELECT 'count|research.post_markdown_backups(post_proposals)|' || count(*)
  FROM research.post_markdown_backups WHERE storage_table = 'post_proposals';
SELECT 'schema|' || n.nspname || '|owner=' || pg_get_userbyid(n.nspowner)
  FROM pg_namespace n
 WHERE n.nspname IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout') ORDER BY 1;
SELECT 'schema-objects|' || n.nspname || '|relkind=' || c.relkind::text || '|' || count(*)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname IN ('runner_runtime', 'runner_bindings', 'runner_termination', 'runner_rollout')
 GROUP BY n.nspname, c.relkind ORDER BY 1;
SELECT 'role|' || rolname || '|login=' || rolcanlogin || '|super=' || rolsuper || '|createrole=' || rolcreaterole
       || '|createdb=' || rolcreatedb || '|replication=' || rolreplication || '|bypassrls=' || rolbypassrls
  FROM pg_roles
 WHERE rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer') ORDER BY 1;
SELECT 'member|' || r.rolname || '|' || m.rolname || '|login=' || m.rolcanlogin
  FROM pg_auth_members a JOIN pg_roles r ON r.oid = a.roleid JOIN pg_roles m ON m.oid = a.member
 WHERE r.rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
    OR m.rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
 ORDER BY 1;
-- Every shared dependency on the three roles, split into "reviewed" (0012 drops the object, or revokes exactly
-- that ACL: db/research_0012_remove_chatbot.sql) and "remaining". 0012 refuses while anything remains after
-- its revokes, so the gate requires no "remaining" line. Objects in another database or shared objects cannot be
-- resolved from here and always count as remaining.
WITH deps AS (
  SELECT coalesce(d.datname, '(shared)')::text AS db, r.rolname::text AS role, s.deptype::text AS deptype,
         s.classid::regclass::text AS class,
         CASE
           WHEN s.dbid <> (SELECT oid FROM pg_database WHERE datname = current_database()) THEN NULL
           WHEN s.classid = 'pg_namespace'::regclass THEN
             (SELECT x.nspname::text FROM pg_namespace x WHERE x.oid = s.objid)
           WHEN s.classid = 'pg_class'::regclass THEN
             (SELECT n.nspname::text || '.' || c.relname::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = s.objid)
           WHEN s.classid = 'pg_proc'::regclass THEN
             (SELECT n.nspname::text || '.' || p.proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.oid = s.objid)
           WHEN s.classid = 'pg_type'::regclass THEN
             (SELECT n.nspname::text || '.' || t.typname::text FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid = s.objid)
         END AS object
    FROM pg_shdepend s
    JOIN pg_roles r ON s.refclassid = 'pg_authid'::regclass AND r.oid = s.refobjid
    LEFT JOIN pg_database d ON d.oid = s.dbid
   WHERE r.rolname IN ('anxious_runner_controller', 'anxious_runner_observer', 'anxious_runner_binding_writer')
), classified AS (
  SELECT db, role, deptype, class, object,
         CASE
           WHEN object IS NULL THEN 'remaining'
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
)
SELECT 'deps|' || db || '|' || role || '|' || kind || '|' || count(*) FROM classified GROUP BY db, role, kind ORDER BY 1;
SELECT 'remaining|' || db || '|' || role || '|' || deptype || '|' || class || '|' || coalesce(object, '(other database or shared)')
  FROM classified WHERE kind = 'remaining' ORDER BY 1;
COMMIT;
