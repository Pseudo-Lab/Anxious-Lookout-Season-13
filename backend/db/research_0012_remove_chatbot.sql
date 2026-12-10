-- #124 0012: remove the chatbot, runner and proposal data (decisions D1, D2). Forward only.
-- One transaction (Alembic). Nothing here uses CASCADE: an object outside the reviewed lists
-- makes a RESTRICT drop fail and the whole migration roll back, leaving 0011 intact.
-- Version history and author provenance (research.versions / research.post_versions rows,
-- author_kind 'codex', author_conversation_id values and their CHECKs) are not touched.
SET LOCAL lock_timeout = '10s';

-- 1. Runner schemas (applied outside Alembic by the removed runner migrators; runner_rollout
--    exists only where #101 was installed). Reviewed tables only, then the schema RESTRICT.
DROP TABLE IF EXISTS
  runner_rollout.targets, runner_rollout.owners,
  runner_termination.stops, runner_termination.entries,
  runner_bindings.bindings, runner_bindings.resources,
  runner_runtime.schema_version, runner_runtime.registry, runner_runtime.entry_receipts,
  runner_runtime.admissions, runner_runtime.outbox;
-- Owned by anxious_runner_binding_writer: dropped before that role.
DROP FUNCTION IF EXISTS runner_rollout.move_image(uuid,uuid,jsonb,text);
DROP SCHEMA IF EXISTS runner_rollout RESTRICT;
DROP SCHEMA IF EXISTS runner_termination RESTRICT;
DROP SCHEMA IF EXISTS runner_bindings RESTRICT;
DROP SCHEMA IF EXISTS runner_runtime RESTRICT;

-- 2. Chatbot conversations and the proposal tables (no incoming foreign key; RESTRICT keeps
--    it so). The private 0007 Markdown backups of proposal rows are proposal data (D2); every
--    other backup row stays.
DELETE FROM research.post_markdown_backups WHERE storage_table = 'post_proposals';
DROP TABLE research.conversations, research.document_proposals, research.post_proposals RESTRICT;

-- 3. Chatbot-only NOLOGIN roles. Only the reviewed grants they hold outside the dropped
--    objects are revoked here; anything else still depending on a role (privileges or objects
--    in this or another database, default privileges) refuses the migration. Login roles that
--    were granted these roles are dropped by the #124 cleanup runbook, not here.
DO $remove_roles$
DECLARE
  role_name text;
  role_row record;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anxious_runner_controller','anxious_runner_observer','anxious_runner_binding_writer'] LOOP
    SELECT oid, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls
      INTO role_row FROM pg_catalog.pg_roles WHERE rolname = role_name;
    CONTINUE WHEN NOT FOUND;
    IF role_row.rolcanlogin OR role_row.rolsuper OR role_row.rolcreaterole OR role_row.rolcreatedb
       OR role_row.rolreplication OR role_row.rolbypassrls THEN
      RAISE EXCEPTION 'runner role is not a plain NOLOGIN role' USING ERRCODE = 'object_not_in_prerequisite_state';
    END IF;
    IF role_name IN ('anxious_runner_controller','anxious_runner_observer') THEN
      EXECUTE format('REVOKE SELECT, UPDATE (updated_at) ON auth.accounts FROM %I', role_name);
      EXECUTE format('REVOKE USAGE ON SCHEMA auth FROM %I', role_name);
    END IF;
    IF role_name = 'anxious_runner_observer' THEN
      EXECUTE format('REVOKE SELECT (token_hash, account_id, expires_at) ON auth.sessions FROM %I', role_name);
      EXECUTE format('REVOKE USAGE ON SCHEMA research FROM %I', role_name);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend
               WHERE refclassid = 'pg_catalog.pg_authid'::regclass AND refobjid = role_row.oid) THEN
      RAISE EXCEPTION 'runner role still has privileges or objects' USING ERRCODE = 'dependent_objects_still_exist';
    END IF;
    EXECUTE format('DROP ROLE %I', role_name);
  END LOOP;
END
$remove_roles$;
