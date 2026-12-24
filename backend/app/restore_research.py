"""Validate a restored candidate DB, reapply reviewed grants, revoke old logins."""
import argparse
import re
import sys
from pathlib import Path

from psycopg import sql
from sqlalchemy import create_engine, text
from sqlalchemy.pool import NullPool

from .research_schema_contract import since, validate_research
from .schema_contract import validate_v1
from .settings import secret


def restore_candidate(url, password, expected_database):
    # Deliberately accept only explicitly named restore candidates, never the
    # ordinary live DB name or the implicit ADMIN_DATABASE_URL environment.
    if not url or len(password) < 16 or not re.fullmatch(r"restore_[a-z0-9_]+", expected_database):
        raise ValueError("Explicit isolated restore candidate inputs are required")
    engine = create_engine(url, poolclass=NullPool, hide_parameters=True, connect_args={"connect_timeout": 3})
    try:
        with engine.begin() as connection:
            if connection.execute(text("SELECT current_database()")).scalar_one() != expected_database:
                raise RuntimeError("Restore database does not match the explicit candidate")
            connection.execute(text("SELECT pg_advisory_xact_lock(44004)"))
            validate_v1(connection)
            if connection.execute(text("SELECT version_num FROM auth.alembic_version")).scalar_one() != "0001_auth":
                raise RuntimeError("Restore authentication revision is unsupported")
            marker = validate_research(connection, check_privileges=False)
            existing = connection.execute(text("SELECT 1 FROM pg_roles WHERE rolname='anxious_api'")).first()
            if not existing:
                connection.connection.driver_connection.execute(sql.SQL("CREATE ROLE anxious_api LOGIN PASSWORD {}").format(sql.Literal(password)))
            frozen = Path(__file__).resolve().parent.parent / "db"
            # #124: a 0012 candidate takes one explicit grant list; the 001-0011 chain below also grants on
            # the tables 0012 dropped. Earlier markers keep the chain unchanged.
            inputs = ["001_auth.sql", "002_research.sql"]
            if since(marker, '0003_sessions'):
                inputs.append("003_sessions.sql")
            if since(marker, '0004_publication'):
                inputs.append("004_publication.sql")
            if since(marker, '0005_writing'):
                inputs.append('005_writing.sql')
            if since(marker, '0006_posts'):
                inputs.append('006_posts.sql')
            if since(marker, '0007_post_blocks'):
                inputs.append('007_post_blocks.sql')
            if since(marker, '0008_version_authors'):
                inputs.append('008_version_authors.sql')
            if since(marker, '0009_research_pats'):
                inputs.append('009_research_pats.sql')
            if since(marker, '0010_research_wiki'):
                inputs.append('research_0010_wiki.sql')  # No grants of its own; kept for a complete reviewed input list.
            if since(marker, '0011_ui_feedback'):
                inputs.append('research_0011_ui_feedback.sql')  # REVOKE/GRANT EXECUTE on the membership audit function.
            if since(marker, '0012_remove_chatbot'):
                inputs = ['research_0012_restore_grants.sql']
            if since(marker, '0013_post_comments'):
                inputs.append('research_0013_post_comments.sql')
            if since(marker, '0014_material_attachments'):
                inputs.append('research_0014_material_attachments.sql')
            for filename in inputs:
                for statement in (frozen / filename).read_text().split(";"):
                    statement = statement.strip()
                    if statement.startswith(("GRANT ", "REVOKE ")):
                        connection.execute(text(statement))
            for schema in ("auth", "research"):
                connection.execute(text(f"REVOKE ALL ON {schema}.alembic_version FROM PUBLIC"))
                connection.execute(text(f"GRANT SELECT ON {schema}.alembic_version TO anxious_api"))
            validate_research(connection)
            if since(marker, '0007_post_blocks'):
                from research_alembic.post_blocks_migration import verify_backups
                verify_backups(connection)
            # Restore revokes browser and PAT grants without deleting any versions or relations.
            connection.execute(text("DELETE FROM auth.sessions"))
            connection.execute(text("DELETE FROM auth.oauth_transactions"))
            if since(marker, '0009_research_pats'):
                connection.execute(text('UPDATE research.credentials SET revoked_at=COALESCE(revoked_at,clock_timestamp())'))
            # A pre-#124 backup still holds chatbot conversations: clear their tool grants (#124: no
            # code reads them any more; the table is absent once the chatbot data migration ran).
            if since(marker, '0003_sessions') and connection.execute(
                    text("SELECT to_regclass('research.conversations')")).scalar_one() is not None:
                connection.execute(text("""
                    UPDATE research.conversations
                    SET tool_token_hash=NULL, tool_expires_at=NULL, login_hash=NULL,
                        state=CASE WHEN state='running' THEN 'failed' ELSE state END,
                        error_code=CASE WHEN state='running' THEN 'codex_interrupted' ELSE error_code END,
                        version=CASE WHEN state='running' THEN version+1 ELSE version END
                """))
            return marker
    finally:
        engine.dispose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Explicit new isolated restored candidate; no schema reset/downgrade")
    parser.add_argument("--database", required=True)
    parser.add_argument("--confirm-isolated-candidate", action="store_true", required=True)
    args = parser.parse_args()
    try:
        marker = restore_candidate(secret("RESTORE_DATABASE_URL"), secret("API_DATABASE_PASSWORD"), args.database)
    except Exception:
        print("Isolated research restore validation failed; SQL and credentials are not printed", file=sys.stderr)
        sys.exit(1)
    print(f"PASS isolated candidate {marker}; reviewed grants reapplied, prior logins/tool grants revoked, private records retained")
