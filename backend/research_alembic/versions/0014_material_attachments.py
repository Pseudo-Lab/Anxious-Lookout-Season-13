"""#106: PDF attachments of materials, their object ledger and page texts (additive; three new tables)."""
from pathlib import Path
from alembic import op

revision = '0014_material_attachments'
down_revision = '0013_post_comments'
branch_labels = None
depends_on = None


def upgrade():
    ddl = (Path(__file__).resolve().parents[2] / 'db/research_0014_material_attachments.sql').read_text()
    op.get_bind().connection.driver_connection.execute(ddl, prepare=False)


def downgrade():
    # An image before #106 does not serve 0014; rollback is a forward fix with a 0014-compatible image.
    raise RuntimeError('Retain attachments and their object ledger; use a compatible application image')
