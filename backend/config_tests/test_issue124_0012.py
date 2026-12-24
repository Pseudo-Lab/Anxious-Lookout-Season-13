"""#124 B4: migration 0012_remove_chatbot, the 0011/0012 serving contract and the 0012 restore grants (no database)."""
import importlib.util
import re
from pathlib import Path

import pytest

from app.research_schema_contract import (CURRENT, REMOVED_TABLES, REVISIONS, RUNNER_ROLES, RUNNER_SCHEMAS, SERVED,
                                          proposals_retained)

ROOT = Path(__file__).resolve().parents[1]
SQL = (ROOT / 'db/research_0012_remove_chatbot.sql').read_text()
CODE = '\n'.join(line for line in SQL.splitlines() if not line.lstrip().startswith('--'))


def module():
    spec = importlib.util.spec_from_file_location('m0012', ROOT / 'research_alembic/versions/0012_remove_chatbot.py')
    loaded = importlib.util.module_from_spec(spec); spec.loader.exec_module(loaded)
    return loaded


def test_revision_chain_served_pair_and_no_downgrade():
    loaded = module()
    assert loaded.revision == '0012_remove_chatbot' and loaded.down_revision == '0011_ui_feedback'
    with pytest.raises(RuntimeError):
        loaded.downgrade()
    from app.migrate import ATTACHMENTS_REVISION, POST_COMMENTS_REVISION, RESEARCH_REVISIONS, REMOVE_CHATBOT_REVISION, UI_FEEDBACK_REVISION
    assert CURRENT == RESEARCH_REVISIONS[-1] and REMOVE_CHATBOT_REVISION == RESEARCH_REVISIONS[-3] and REVISIONS == RESEARCH_REVISIONS
    assert SERVED == (UI_FEEDBACK_REVISION, REMOVE_CHATBOT_REVISION, POST_COMMENTS_REVISION, ATTACHMENTS_REVISION)  # #137, #106


def test_proposal_references_follow_the_marker():
    assert [proposals_retained(m) for m in REVISIONS] == [False] * 4 + [True] * 6 + [False] * 3
    for unknown in ('9999_unknown', '0014_future', ''):
        with pytest.raises(RuntimeError):
            proposals_retained(unknown)  # #124 review B4 r1: never read as "no proposals"
    from app.post_images import retained
    assert [kind for kind, _ in retained('0011_ui_feedback')] == ['draft', 'proposal', 'version', 'publication']
    assert [kind for kind, _ in retained('0012_remove_chatbot')] == ['draft', 'version', 'publication']


def test_sql_has_no_cascade_and_drops_only_reviewed_objects():
    assert 'CASCADE' not in CODE.upper()
    for schema in RUNNER_SCHEMAS:
        assert f'DROP SCHEMA IF EXISTS {schema} RESTRICT;' in CODE
    assert 'DROP TABLE research.conversations, research.document_proposals, research.post_proposals RESTRICT;' in CODE
    for role in RUNNER_ROLES:
        assert f"'{role}'" in CODE
    assert tuple(REMOVED_TABLES) == ('conversations', 'document_proposals', 'post_proposals')
    # Every DROP names only runner objects or the three removed research tables.
    for statement in re.findall(r'DROP (?:TABLE|SCHEMA|FUNCTION)[^;]*;', CODE):
        names = re.findall(r'\b(runner_\w+|research\.\w+)', statement)
        assert names and all(n.startswith('runner_') or n in {'research.' + t for t in REMOVED_TABLES} for n in names), statement


def test_sql_keeps_versions_and_provenance():
    """Forward-only and provenance-preserving: the only row change is the D2 proposal backup delete."""
    assert re.findall(r'\b(?:UPDATE|DELETE FROM|TRUNCATE|INSERT INTO)\s+[\w.]+', CODE) == ['DELETE FROM research.post_markdown_backups']
    assert "DELETE FROM research.post_markdown_backups WHERE storage_table = 'post_proposals';" in CODE
    for name in ('versions', 'post_versions', 'author_kind', 'author_conversation_id', 'ALTER TABLE'):
        assert name not in CODE, name


def test_sql_revokes_only_reviewed_local_grants_then_refuses_leftovers():
    revokes = re.findall(r"REVOKE [^']*", CODE)
    assert sorted(revokes) == sorted([
        'REVOKE SELECT, UPDATE (updated_at) ON auth.accounts FROM %I',
        'REVOKE USAGE ON SCHEMA auth FROM %I',
        'REVOKE SELECT (token_hash, account_id, expires_at) ON auth.sessions FROM %I',
        'REVOKE USAGE ON SCHEMA research FROM %I'])
    shdepend = CODE.index('pg_catalog.pg_shdepend')
    assert CODE.index('rolcanlogin OR') < shdepend < CODE.index("EXECUTE format('DROP ROLE %I', role_name)")
    assert CODE.index('DROP FUNCTION IF EXISTS runner_rollout.move_image') < CODE.index('DO $remove_roles$')
    assert CODE.index("SET LOCAL lock_timeout = '10s';") < CODE.index('DROP ')


def statements(name):
    """The restore_research parser: chunks split on ';' that start with GRANT/REVOKE."""
    return [s.strip() for s in (ROOT / 'db' / name).read_text().split(';') if s.strip().startswith(('GRANT ', 'REVOKE '))]


def test_0012_restore_grants_are_the_frozen_chain_minus_dropped_tables():
    chain = [s for name in ('001_auth.sql', '002_research.sql', '004_publication.sql', '005_writing.sql', '006_posts.sql',
                            '007_post_blocks.sql', '008_version_authors.sql', '009_research_pats.sql',
                            'research_0010_wiki.sql', 'research_0011_ui_feedback.sql') for s in statements(name)]
    rewritten = {
        'REVOKE ALL ON research.document_drafts,research.document_proposals FROM PUBLIC': 'REVOKE ALL ON research.document_drafts FROM PUBLIC',
        'GRANT SELECT,INSERT,UPDATE ON research.document_drafts,research.document_proposals TO anxious_api': 'GRANT SELECT,INSERT,UPDATE ON research.document_drafts TO anxious_api',
        'REVOKE ALL ON research.post_proposals FROM PUBLIC': None,
        'GRANT SELECT,INSERT,UPDATE ON research.post_proposals TO anxious_api': None,
    }
    expected = [rewritten.get(s, s) for s in chain if rewritten.get(s, s) is not None]
    assert statements('research_0012_restore_grants.sql') == expected
    text = (ROOT / 'db/research_0012_restore_grants.sql').read_text()
    assert len(expected) == text.count(';') == 33  # no statement hidden behind a comment chunk
    assert not any(t in text.split('-- #124')[0] for t in ('conversations', 'proposals'))
    assert statements('003_sessions.sql') and all('conversations' in s for s in statements('003_sessions.sql'))


def test_restore_uses_the_explicit_list_for_0012_and_the_chain_before():
    source = (ROOT / 'app/restore_research.py').read_text()
    assert "if since(marker, '0012_remove_chatbot'):\n                inputs = ['research_0012_restore_grants.sql']" in source
    assert 'inputs = ["001_auth.sql", "002_research.sql"]' in source


def test_runner_sql_left_db_for_test_fixtures():
    assert not list((ROOT / 'db').glob('*runner*'))
    assert len(list((ROOT / 'tests/fixtures/runner_db').glob('*.sql'))) == 8
