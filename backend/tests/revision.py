"""#124: the served research revision the shared DB test schema runs at.

One API image serves 0011 (before the chatbot data migration) and 0012 (after it), and
0013 (#137 comments) and 0014 (#106 attachments). The suite runs at 0014 by default;
TEST_RESEARCH_REVISION=0011_ui_feedback, 0012_remove_chatbot or 0013_post_comments runs the same suite against that revision. Isolated migration/restore tests create their own databases at explicit revisions.
"""
import os

from app.research_schema_contract import SERVED, proposals_retained, since

REVISION = os.environ.get('TEST_RESEARCH_REVISION', '0014_material_attachments')
if REVISION not in SERVED:
    raise RuntimeError('TEST_RESEARCH_REVISION must be a served research revision')
# The chatbot conversations and the proposal tables exist only before 0012.
CHATBOT_TABLES = not since(REVISION, '0012_remove_chatbot')
PROPOSALS = proposals_retained(REVISION)
COMMENTS = since(REVISION, '0013_post_comments')
ATTACHMENTS = since(REVISION, '0014_material_attachments')
