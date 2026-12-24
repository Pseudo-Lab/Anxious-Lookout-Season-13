"""#119 L1/L3, the R2 revert of M2, and migration 0011 without a database."""
import base64
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.exc import DBAPIError

from app import membership
from app import research_pats as pats
from app.research import ResearchError
from app.research_receipts import MUTATIONS
from config_tests.test_research_pats import principal

ROOT = Path(__file__).resolve().parents[1]
SQL = (ROOT / 'db/research_0011_ui_feedback.sql').read_text()


# --- migration 0011 -------------------------------------------------------------------------------------------------

def test_revision_chain_and_no_downgrade():
    """PM correction: like every earlier research revision, 0011 refuses downgrade (rollback = forward-fix)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location('m0011', ROOT / 'research_alembic/versions/0011_ui_feedback.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    assert module.revision == '0011_ui_feedback' and module.down_revision == '0010_research_wiki'
    with pytest.raises(RuntimeError):
        module.downgrade()
    from app.migrate import RESEARCH_REVISIONS, UI_FEEDBACK_REVISION
    from app.research_schema_contract import REVISIONS, SERVED
    # #124: 0012 follows 0011, #137: 0013 follows 0012, #106: 0014 follows 0013; one image serves all four.
    assert UI_FEEDBACK_REVISION == RESEARCH_REVISIONS[-4] == REVISIONS[-4] and UI_FEEDBACK_REVISION in SERVED


def test_every_api_readiness_check_requires_a_served_revision():
    """The image never serves an older database; equality checks moved together (no stray 0010 equality).
    #124: the 0011 equality became membership in SERVED (0011 or 0012)."""
    for path in (ROOT / 'app').glob('*.py'):
        text = path.read_text()
        assert "!= '0010_research_wiki'" not in text and '!= "0010_research_wiki"' not in text, path.name
    for name in ('posts.py', 'post_publications.py', 'research_api.py', 'research.py'):  # conversations.py went with #124
        source = (ROOT / 'app' / name).read_text()
        assert "!= '0011_ui_feedback'" not in source and 'SERVED' in source, name


def test_0011_changes_no_table():
    """#119 R2: 0011 adds only the audit function; credentials keeps the #104 D2 shape (no access column)."""
    assert not (ROOT / 'db/research_0011_ui_feedback_contract.json').exists()
    ddl = SQL.split('$audit$')[0] + SQL.split('$audit$')[2]
    assert 'ALTER TABLE' not in ddl and 'CREATE TABLE' not in ddl and 'access' not in ddl.replace('ACCESS', '')
    assert 'research_0011_ui_feedback_contract' not in (ROOT / 'app/research_schema_contract.py').read_text()


def test_audit_function_is_definer_pinned_and_executable_by_the_api_only():
    from app.research_schema_contract import AUDIT_FUNCTION
    signature = AUDIT_FUNCTION.removeprefix('research.membership_audit')
    assert 'SECURITY DEFINER SET search_path = pg_catalog AS $audit$' in SQL
    assert f'REVOKE ALL ON FUNCTION {AUDIT_FUNCTION} FROM PUBLIC;' in SQL
    assert f'GRANT EXECUTE ON FUNCTION {AUDIT_FUNCTION} TO anxious_api;' in SQL
    assert 'CREATE FUNCTION research.membership_audit(actor_cookie text, actor_origin text, target_id uuid,' in SQL
    assert signature == '(text,text,uuid,timestamptz,uuid,integer)'
    body = SQL.split('$audit$')[1]
    # Same session proof as research.set_membership, then approved-admin; refusal is SQLSTATE 42501.
    membership_body = (ROOT / 'db/004_publication.sql').read_text().split('$membership$')[1]
    proof = re.search(r"proof := .*?'hex'\);", membership_body, re.S).group(0)
    assert proof in body and "a.role='admin' AND a.is_approved" in body
    assert body.count("ERRCODE = 'insufficient_privilege'") == 2
    assert 'auth.permission_audit' in body and 'INSERT' not in body and 'UPDATE' not in body and 'DELETE' not in body
    assert 'row_limit NOT BETWEEN 1 AND 101' in body


def test_restore_reapplies_exactly_the_0011_grant_statements():
    statements = [part.strip() for part in SQL.split(';') if part.strip().startswith(('GRANT ', 'REVOKE '))]
    assert statements == ['REVOKE ALL ON FUNCTION research.membership_audit(text,text,uuid,timestamptz,uuid,integer) FROM PUBLIC',
                          'GRANT EXECUTE ON FUNCTION research.membership_audit(text,text,uuid,timestamptz,uuid,integer) TO anxious_api']
    assert "inputs.append('research_0011_ui_feedback.sql')" in (ROOT / 'app/restore_research.py').read_text()


# --- R2: PATs stay one authority (#104 D2) -------------------------------------------------------------------------

def test_no_read_only_tokens_after_0011():
    """#119 R2 reverts M2: no access attribute, field or read-only check; every PAT is checked as in #104 D2."""
    from app.pat_management import Create
    from app.pat_models import Credential
    from pydantic import ValidationError
    assert 'access' not in Credential.__table__.columns and 'access' not in pats.Principal.__dataclass_fields__
    for value in ('read', 'write'):
        with pytest.raises(ValidationError):
            Create.model_validate({'name': 'x', 'access': value})
    assert 'Read-only token' not in (ROOT / 'app/research_pats.py').read_text()
    for old_scope in ('read', 'write'):
        row, token, account = principal(); row.scope = old_scope
        pats.allowed(pats.resolve(row, token, account), 'research_document_save', MUTATIONS)
    row = SimpleNamespace(id=uuid4(), name='n', created_at=datetime(2026, 11, 1, tzinfo=timezone.utc),
                          expires_at=datetime(2026, 12, 1, tzinfo=timezone.utc), revoked_at=None, last_used_at=None)
    assert set(pats.value(row, None)) == {'id', 'name', 'issuedAt', 'expiresAt', 'revokedAt', 'lastUsedAt'}


# --- L1 admin filters, L3 audit -------------------------------------------------------------------------------------

def compiled(statement):
    value = statement.compile(dialect=postgresql.dialect())
    return str(value), value.params


def test_account_filters():
    text, params = compiled(membership.account_filters(False, 'editor', '50%'))
    assert 'auth.accounts.is_approved IS false' in text and 'auth.accounts.role = %(role_1)s' in text
    assert 'ILIKE' in text and params['role_1'] == 'editor' and '50/%' in params.values()
    assert 'WHERE' not in compiled(membership.account_filters())[0]


@pytest.mark.parametrize('kwargs', [{'role': 'owner'}, {'q': ''}, {'q': 'a' * 101}, {'q': 'a\x00'}])
def test_account_filters_reject(kwargs):
    with pytest.raises(ResearchError):
        membership.account_filters(**kwargs)


class AuditDB:
    def __init__(self, rows=(), error=None):
        self.rows, self.error, self.calls = list(rows), error, []

    def execute(self, statement, params):
        self.calls.append((str(statement), params))
        if self.error:
            raise self.error
        return SimpleNamespace(all=lambda: self.rows)


def audit_row(n, actor='account:00000000-0000-4000-8000-0000000000aa', login='admin'):
    return SimpleNamespace(audit_id=UUID(int=n), audit_time=datetime(2026, 11, n, tzinfo=timezone.utc), actor_label=actor,
                           actor_login=login, target_account_id=UUID(int=99), target_login='member', target_github_id='42',
                           change_reason='why', before_state={'role': 'commenter', 'isApproved': False},
                           after_state={'role': 'editor', 'isApproved': True})


def test_audit_page_calls_the_function_with_typed_parameters_and_pages():
    db = AuditDB([audit_row(3), audit_row(2), audit_row(1, actor='operator-cli', login=None)])
    value = membership.audit_page(db, 'cookie', 'https://o', None, 2, None)
    statement, params = db.calls[0]
    assert 'research.membership_audit(CAST(:cookie AS text)' in statement and 'CAST(:row_limit AS integer)' in statement
    assert params == {'cookie': 'cookie', 'origin': 'https://o', 'target': None, 'after_time': None, 'after_id': None, 'row_limit': 3}
    assert [item['id'] for item in value['items']] == [str(UUID(int=3)), str(UUID(int=2))]
    assert value['items'][0]['actor'] == {'kind': 'account', 'accountId': '00000000-0000-4000-8000-0000000000aa', 'login': 'admin'}
    assert value['items'][0]['account'] == {'accountId': str(UUID(int=99)), 'login': 'member', 'githubId': '42'}
    assert value['items'][0]['before'] == {'role': 'commenter', 'isApproved': False}
    decoded = json.loads(base64.urlsafe_b64decode(value['nextCursor'] + '=' * (-len(value['nextCursor']) % 4)))
    assert decoded == ['2026-11-02T00:00:00Z', str(UUID(int=2))]
    target = uuid4()
    membership.audit_page(db, 'cookie', 'https://o', target, 2, value['nextCursor'])
    params = db.calls[1][1]
    assert params['after_id'] == UUID(int=2) and params['after_time'] == datetime(2026, 11, 2, tzinfo=timezone.utc)
    assert params['target'] == target


def test_operator_actor_is_shown_as_its_label():
    assert membership.audit_value(audit_row(1, actor='operator-cli', login=None))['actor'] == {'kind': 'operator', 'label': 'operator-cli'}


@pytest.mark.parametrize('cursor', ['!!!', 'a' * 513, base64.urlsafe_b64encode(b'["2026-11-01T00:00:00", "x"]').decode()])
def test_audit_bad_cursor_and_limit(cursor):
    with pytest.raises(ResearchError):
        membership.audit_page(AuditDB(), 'c', 'o', None, 30, cursor)
    with pytest.raises(ResearchError):
        membership.audit_page(AuditDB(), 'c', 'o', None, 101, None)


def test_function_refusal_maps_to_403_and_other_errors_propagate():
    refused = DBAPIError('x', {}, SimpleNamespace(sqlstate='42501'))
    with pytest.raises(ResearchError) as caught:
        membership.audit_page(AuditDB(error=refused), 'c', 'o', None, 30, None)
    assert caught.value.args[0] == 'forbidden' and caught.value.args[2] == 403
    other = DBAPIError('x', {}, SimpleNamespace(sqlstate='57014'))
    with pytest.raises(DBAPIError):
        membership.audit_page(AuditDB(error=other), 'c', 'o', None, 30, None)
