"""#137: comments and replies on part of a saved post version (additive; two new tables)."""
from pathlib import Path
from alembic import op

revision = '0013_post_comments'
down_revision = '0012_remove_chatbot'
branch_labels = None
depends_on = None


def upgrade():
    ddl = (Path(__file__).resolve().parents[2] / 'db/research_0013_post_comments.sql').read_text()
    op.get_bind().connection.driver_connection.execute(ddl, prepare=False)


def downgrade():
    # An image before #137 does not serve 0013; rollback is a forward fix with a 0013-compatible image.
    raise RuntimeError('Retain comments and replies; use a compatible application image')
