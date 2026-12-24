"""#124 B4: 0012_remove_chatbot on isolated databases (forward only, provenance kept, fail closed).

Each test makes its own database. The runner schemas and roles are installed from the frozen
pre-#124 SQL in tests/fixtures/runner_db (the runner migrators were removed). The roles are
cluster-wide: a test requires them absent at start and removes them at the end.
"""
import io
import os
import threading
import uuid
from contextlib import contextmanager
from pathlib import Path

import pytest
from PIL import Image
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.migrate import migrate
from app.research_schema_contract import RUNNER_ROLES, RUNNER_SCHEMAS, validate_research

FIXTURES = Path(__file__).resolve().parent / 'fixtures/runner_db'
RUNNER_SQL = ('010_runner_runtime.sql', '016_runner_bindings.sql', '016_runner_termination.sql',
              '016_runner_controller_grants.sql', '016_runner_observer_grants.sql',
              '061_runner_controller_grants.sql', '101_runner_rollout.sql', '101_runner_rollout_grants.sql')
REMOVED = ('conversations', 'document_proposals', 'post_proposals')


@contextmanager
def isolated(admin, monkeypatch, prefix):
    database = prefix + uuid.uuid4().hex
    url = make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
        assert control.execute(text('SELECT count(*) FROM pg_roles WHERE rolname = ANY(:names)'),
                               {'names': list(RUNNER_ROLES)}).scalar_one() == 0, 'runner roles left over in the test cluster'
        control.execute(text('CREATE DATABASE ' + database))
    engine = create_engine(url, hide_parameters=True)
    logins = []
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL', url.render_as_string(hide_password=False))
        yield engine, url, database, logins
    finally:
        engine.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            control.execute(text('DROP DATABASE ' + database + ' WITH (FORCE)'))
            for role in (*RUNNER_ROLES, *logins):
                control.execute(text('DROP ROLE IF EXISTS ' + role))


def install_runner(engine, logins, extra=None):
    """The pre-#124 runner schemas, NOLOGIN roles and grants, plus one login granted the observer role."""
    with engine.begin() as db:
        for name in RUNNER_SQL:
            db.connection.driver_connection.execute((FIXTURES / name).read_text(), prepare=False)
        login = 'runner_login_' + uuid.uuid4().hex[:12]
        logins.append(login)
        db.execute(text(f'CREATE ROLE {login} LOGIN'))
        db.execute(text(f'GRANT anxious_runner_observer TO {login}'))
        if extra:
            db.execute(text(extra))
    return login


def png(color='green'):
    stream = io.BytesIO(); Image.new('RGB', (8, 8), color).save(stream, format='PNG')
    return stream.getvalue()


def seed(engine):
    """0011 rows across every removed table, codex-authored provenance and image references."""
    from app.research import Store
    from app.posts import CreateDraft, create_draft, commit_draft
    from app.writing import DraftCommit
    from app.post_images import upload
    from app.post_block_markdown import convert
    with Session(engine) as db, db.begin():
        owner = db.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('124124','chatbot-removal',true,'editor') RETURNING id")).scalar_one()
        conversation = db.execute(text("INSERT INTO research.conversations(owner_id,title,tool_token_hash) VALUES(:owner,'Old chat',repeat('a',64)) RETURNING id"), {'owner': owner}).scalar_one()
        item = db.execute(text("INSERT INTO research.items(owner_id,kind) VALUES(:owner,'document') RETURNING id"), {'owner': owner}).scalar_one()
        version = db.execute(text("INSERT INTO research.versions(item_id,owner_id,kind,number,title,content) VALUES(:item,:owner,'document',1,'Human','Body') RETURNING id"), {'item': item, 'owner': owner}).scalar_one()
        db.execute(text("INSERT INTO research.versions(item_id,owner_id,kind,number,title,content,author_kind,author_conversation_id) "
                        "VALUES(:item,:owner,'document',2,'Codex','Codex body','codex',:conversation)"), {'item': item, 'owner': owner, 'conversation': conversation})
        db.execute(text('UPDATE research.items SET content_number=2 WHERE id=:item'), {'item': item})
        db.execute(text("INSERT INTO research.document_proposals(owner_id,document_id,base_document_version,base_version_id,title,content) "
                        "VALUES(:owner,:item,1,:version,'Proposal','Proposed body')"), {'owner': owner, 'item': item, 'version': version})
        store = Store(db, owner)
        kept = upload(store, png(), 'image/png', '')        # referenced by a post version
        proposed = upload(store, png('blue'), 'image/png', '')    # referenced only by a proposal
        body = dict(title='Post', content=convert('![kept](' + kept['url'] + ')', 'fixture')[0], description='', slug='',
                    tags=[], coverImageId=None, documentIds=[])
        post = commit_draft(store, create_draft(store, CreateDraft(**body))['id'], DraftCommit(expectedDraftRevision=1))['post']
        proposal = db.execute(text("INSERT INTO research.post_proposals(owner_id,post_id,base_post_version,base_version_id,payload,image_ids,status) "
                                   "VALUES(:owner,:post,1,:version,'{}'::jsonb,ARRAY[CAST(:image AS uuid)],'discarded') RETURNING id"),
                              {'owner': owner, 'post': post['id'], 'version': post['latestVersion']['id'], 'image': proposed['id']}).scalar_one()
        for table, row in (('post_proposals', proposal), ('post_drafts', uuid.uuid4())):
            db.execute(text("INSERT INTO research.post_markdown_backups(storage_table,row_id,markdown,markdown_sha256,canonical_sha256) "
                            "VALUES(:table,:row,'x',repeat('0',64),repeat('0',64))"), {'table': table, 'row': row})
    return {'owner': owner, 'kept': kept['id'], 'proposed': proposed['id'], 'conversation': conversation}


def provenance(engine):
    with engine.connect() as db:
        return {table: [dict(row._mapping) for row in db.execute(text(f'SELECT * FROM research.{table} ORDER BY id'))]
                for table in ('versions', 'post_versions')}


def markdown_backups(engine):
    with engine.connect() as db:
        return [dict(row._mapping) for row in db.execute(text(
            'SELECT * FROM research.post_markdown_backups ORDER BY storage_table, row_id'))]


def state(engine):
    with engine.connect() as db:
        return {
            'marker': db.execute(text('SELECT version_num FROM research.alembic_version')).scalar_one(),
            'tables': sorted(name for name in REMOVED if db.execute(text('SELECT to_regclass(:name)'), {'name': 'research.' + name}).scalar_one()),
            'schemas': db.execute(text('SELECT count(*) FROM pg_namespace WHERE nspname = ANY(:names)'), {'names': list(RUNNER_SCHEMAS)}).scalar_one(),
            'roles': db.execute(text('SELECT count(*) FROM pg_roles WHERE rolname = ANY(:names)'), {'names': list(RUNNER_ROLES)}).scalar_one(),
        }


def remove_image(engine, owner, image):
    from app.research import Store, ResearchError
    from app.post_images import remove
    try:
        with Session(engine) as db, db.begin():
            remove(Store(db, owner), uuid.UUID(image))
    except ResearchError as error:
        return error.code, (error.details or {}).get('reason')
    return 'removed', None


def test_populated_0011_with_runner_to_0012_removes_targets_keeps_provenance(admin, monkeypatch, tmp_path, capsys):
    monkeypatch.setenv('POST_IMAGE_ROOT', str(tmp_path / 'data'))
    with isolated(admin, monkeypatch, 'issue124_full_') as (engine, url, database, logins):
        migrate('0011_ui_feedback')
        login = install_runner(engine, logins)
        rows = seed(engine)
        before = provenance(engine)
        backups = markdown_backups(engine)  # includes the seeded post's own 0007 backups
        assert [row['storage_table'] for row in backups].count('post_proposals') == 1
        assert state(engine) == {'marker': '0011_ui_feedback', 'tables': sorted(REMOVED), 'schemas': 4, 'roles': 3}
        # 0011: a proposal-only image is still protected (rollback to a pre-#124 image stays consistent).
        assert remove_image(engine, rows['owner'], rows['proposed']) == ('conflict', 'image_in_use')

        migrate('0012_remove_chatbot')
        assert '0012_remove_chatbot removed: conversations=1, document_proposals=1, post_proposals=1, ' \
               'post_markdown_backups(post_proposals)=1, runner_schemas=4, runner_roles=3, runner_role_members=1' in capsys.readouterr().out
        assert state(engine) == {'marker': '0012_remove_chatbot', 'tables': [], 'schemas': 0, 'roles': 0}
        after = provenance(engine)
        assert after == before  # every version row, codex authorship and dangling conversation id unchanged
        assert any(row['author_kind'] == 'codex' and row['author_conversation_id'] == rows['conversation'] for row in after['versions'])
        with engine.connect() as db:
            assert validate_research(db) == '0012_remove_chatbot'
        # D2: exactly the proposal backup row is gone; every other backup row is unchanged.
        assert markdown_backups(engine) == [row for row in backups if row['storage_table'] != 'post_proposals']
        with engine.connect() as db:
            # The login that held the observer role stays (the runbook drops it), with no membership left.
            assert db.execute(text('SELECT rolcanlogin FROM pg_roles WHERE rolname=:name'), {'name': login}).scalar_one()
            assert db.execute(text('SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname=:name'), {'name': login}).scalar_one() == 0
        # 0012: the proposal reference is gone; a version reference still protects its image.
        assert remove_image(engine, rows['owner'], rows['kept']) == ('conflict', 'image_in_use')
        assert remove_image(engine, rows['owner'], rows['proposed']) == ('removed', None)

        # Re-running is a no-op, and the marker is never lowered.
        snapshot = provenance(engine), markdown_backups(engine)
        migrate('0012_remove_chatbot'); migrate('0011_ui_feedback')
        assert state(engine)['marker'] == '0012_remove_chatbot' and (provenance(engine), markdown_backups(engine)) == snapshot


def test_never_installed_runner_0011_to_0012(admin, monkeypatch):
    with isolated(admin, monkeypatch, 'issue124_plain_') as (engine, url, database, logins):
        migrate('0011_ui_feedback')
        migrate('0012_remove_chatbot')
        assert state(engine) == {'marker': '0012_remove_chatbot', 'tables': [], 'schemas': 0, 'roles': 0}
        with engine.connect() as db:
            assert validate_research(db) == '0012_remove_chatbot'


def test_fresh_database_migrates_straight_to_0012(admin, monkeypatch):
    with isolated(admin, monkeypatch, 'issue124_fresh_') as (engine, url, database, logins):
        migrate('0012_remove_chatbot')
        with engine.connect() as db:
            assert validate_research(db) == '0012_remove_chatbot'


@pytest.mark.parametrize('extra,refusal', [
    ('CREATE TABLE runner_runtime.unreviewed(id int)', 'unexpected object in a runner schema'),
    ('CREATE TABLE runner_bindings.unreviewed_child(id uuid REFERENCES runner_runtime.registry(owner_id))', 'unreviewed dependent table'),
    ('GRANT CONNECT ON DATABASE {database} TO anxious_runner_observer', 'role privilege outside the reviewed grants'),
    ('ALTER ROLE anxious_runner_controller LOGIN', 'runner role that can log in'),
])
def test_0012_refuses_and_leaves_0011_intact(admin, monkeypatch, extra, refusal):
    with isolated(admin, monkeypatch, 'issue124_refuse_') as (engine, url, database, logins):
        migrate('0011_ui_feedback')
        install_runner(engine, logins, extra.format(database=database))
        before = state(engine)
        with pytest.raises(Exception):
            migrate('0012_remove_chatbot')
        assert state(engine) == before == {'marker': '0011_ui_feedback', 'tables': sorted(REMOVED), 'schemas': 4, 'roles': 3}, refusal
        with engine.connect() as db:
            assert validate_research(db) == '0011_ui_feedback'


def test_0012_lock_timeout_fails_instead_of_waiting(admin, monkeypatch):
    with isolated(admin, monkeypatch, 'issue124_lock_') as (engine, url, database, logins):
        migrate('0011_ui_feedback')
        held, release = threading.Event(), threading.Event()
        def reader():
            with engine.begin() as db:
                db.execute(text('SELECT count(*) FROM research.conversations'))
                held.set(); release.wait(60)
        worker = threading.Thread(target=reader); worker.start()
        try:
            assert held.wait(10)
            with pytest.raises(Exception):
                migrate('0012_remove_chatbot')
        finally:
            release.set(); worker.join()
        assert state(engine)['marker'] == '0011_ui_feedback' and state(engine)['tables'] == sorted(REMOVED)


@pytest.mark.parametrize('revision', ['0011_ui_feedback', '0012_remove_chatbot'])
def test_restore_candidate_reapplies_reviewed_grants(admin, monkeypatch, revision):
    """A restored candidate carries no privileges (pg_dump --no-privileges); both served revisions
    get exactly the reviewed grants back and the API role validates."""
    from app.restore_research import restore_candidate
    from app.database import check_ready
    with isolated(admin, monkeypatch, 'restore_issue124_') as (engine, url, database, logins):
        migrate(revision)
        with engine.begin() as db:
            for schema in ('auth', 'research'):
                db.execute(text(f'REVOKE ALL ON ALL TABLES IN SCHEMA {schema} FROM anxious_api'))
                db.execute(text(f'REVOKE ALL ON SCHEMA {schema} FROM anxious_api'))
            db.execute(text('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA research FROM anxious_api'))
            with pytest.raises(RuntimeError):
                validate_research(db)
        assert restore_candidate(url.render_as_string(hide_password=False), os.environ['API_DATABASE_PASSWORD'], database) == revision
        api = create_engine(url.set(username='anxious_api', password=os.environ['API_DATABASE_PASSWORD']), hide_parameters=True)
        try:
            with api.connect() as db:
                assert validate_research(db) == revision
            check_ready(api)
        finally:
            api.dispose()
