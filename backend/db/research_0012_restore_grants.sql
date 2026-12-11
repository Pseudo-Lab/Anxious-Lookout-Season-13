REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM PUBLIC;
GRANT USAGE ON SCHEMA auth TO anxious_api;
GRANT SELECT ON auth.schema_version, auth.accounts TO anxious_api;
GRANT INSERT(github_id, login) ON auth.accounts TO anxious_api;
GRANT UPDATE(login, updated_at) ON auth.accounts TO anxious_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON auth.sessions, auth.oauth_transactions TO anxious_api;
REVOKE ALL ON SCHEMA research FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA research FROM PUBLIC;
GRANT USAGE ON SCHEMA research TO anxious_api;
GRANT SELECT, INSERT, UPDATE ON research.items,research.relations TO anxious_api;
GRANT SELECT, INSERT ON research.versions,research.idempotency TO anxious_api;
REVOKE ALL ON research.publications,research.publication_heads FROM PUBLIC;
GRANT SELECT,INSERT ON research.publications TO anxious_api;
GRANT SELECT,INSERT,UPDATE ON research.publication_heads TO anxious_api;
REVOKE ALL ON FUNCTION research.set_membership(text,text,uuid,boolean,text,timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION research.set_membership(text,text,uuid,boolean,text,timestamptz,text) TO anxious_api;
REVOKE ALL ON research.document_drafts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON research.document_drafts TO anxious_api;
REVOKE ALL ON research.posts,research.post_versions,research.post_drafts FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON research.posts,research.post_drafts TO anxious_api;
GRANT SELECT,INSERT ON research.post_versions TO anxious_api;
REVOKE ALL ON research.post_publications,research.post_publication_heads FROM PUBLIC;
GRANT SELECT,INSERT ON research.post_publications TO anxious_api;
GRANT SELECT,INSERT,UPDATE ON research.post_publication_heads TO anxious_api;
REVOKE ALL ON research.post_images FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE ON research.post_images TO anxious_api;
REVOKE ALL ON research.post_markdown_backups FROM PUBLIC,anxious_api;
REVOKE ALL ON research.credentials, research.pat_issuances, research.pat_audit FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON research.credentials TO anxious_api;
GRANT SELECT, INSERT ON research.pat_issuances, research.pat_audit TO anxious_api;
REVOKE ALL ON FUNCTION research.membership_audit(text,text,uuid,timestamptz,uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION research.membership_audit(text,text,uuid,timestamptz,uuid,integer) TO anxious_api;
-- #124: the complete reviewed application grants of a 0012 database, reapplied by
-- app.restore_research to a restored 0012 candidate (backups carry no privileges). It replaces
-- the per-revision file chain for 0012 only: those files also grant on research.conversations,
-- research.document_proposals and research.post_proposals, which 0012 dropped, and 005 binds
-- document_drafts and document_proposals in one statement. Each statement above is the frozen
-- 001-0011 statement minus the dropped tables (config_tests/test_issue124_0012.py checks this).
-- Comments stay below the last statement: restore_research skips a chunk that starts with "--".
