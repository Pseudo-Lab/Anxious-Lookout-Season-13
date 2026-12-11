"""#124: remove the chatbot conversations, the proposal tables, the runner schemas and the
chatbot-only NOLOGIN roles. Forward only; version history and author provenance are kept."""
from pathlib import Path

from alembic import op
from sqlalchemy import text

revision = '0012_remove_chatbot'
down_revision = '0011_ui_feedback'
branch_labels = None
depends_on = None


def counts(bind):
    """What this revision removes, as counts only (no content, no login names): the Job log records it."""
    result = {table: bind.execute(text(f'SELECT count(*) FROM research.{table}')).scalar_one()
              for table in ('conversations', 'document_proposals', 'post_proposals')}
    result['post_markdown_backups(post_proposals)'] = bind.execute(text(
        "SELECT count(*) FROM research.post_markdown_backups WHERE storage_table='post_proposals'")).scalar_one()
    result['runner_schemas'] = bind.execute(text(
        "SELECT count(*) FROM pg_namespace WHERE nspname IN ('runner_runtime','runner_bindings','runner_termination','runner_rollout')")).scalar_one()
    roles = "('anxious_runner_controller','anxious_runner_observer','anxious_runner_binding_writer')"
    result['runner_roles'] = bind.execute(text(f'SELECT count(*) FROM pg_roles WHERE rolname IN {roles}')).scalar_one()
    result['runner_role_members'] = bind.execute(text(
        f'SELECT count(DISTINCT m.member) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname IN {roles}')).scalar_one()
    return result


def upgrade():
    bind = op.get_bind()
    bind.execute(text("SET LOCAL lock_timeout = '10s'"))  # before the counts touch the tables, too
    removed = counts(bind)
    ddl = (Path(__file__).resolve().parents[2] / 'db/research_0012_remove_chatbot.sql').read_text()
    bind.connection.driver_connection.execute(ddl, prepare=False)
    print('0012_remove_chatbot removed: ' + ', '.join(f'{key}={value}' for key, value in removed.items()), flush=True)


def downgrade():
    # The removed data is gone; recovery from 0012 is the reviewed backup restore (#124 B5), never a downgrade.
    raise RuntimeError('0012 is forward-only; restore the pre-0012 backup through the reviewed procedure')
