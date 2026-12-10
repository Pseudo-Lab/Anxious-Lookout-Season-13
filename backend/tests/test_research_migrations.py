import pytest
from sqlalchemy import text

from app.migrate import migrate
from app.research_schema_contract import validate_research
from tests.test_migrations import legacy, migration_db, snapshot


def test_first_research_upgrade_preserves_populated_m2(migration_db):
    engine, _ = migration_db
    legacy(engine)
    migrate()  # Establish a populated pure M2 database before the first M3 upgrade.
    with engine.connect() as db:
        assert db.execute(text("SELECT to_regnamespace('research')")).scalar_one() is None
    before = snapshot(engine)
    migrate("0002_research")
    assert snapshot(engine) == before
    with engine.connect() as db:
        assert validate_research(db) == "0002_research"
        assert db.execute(text("SELECT version_num FROM auth.alembic_version")).scalar_one() == "0001_auth"


def test_failed_first_research_upgrade_retains_populated_m2(migration_db, monkeypatch):
    engine, _ = migration_db
    legacy(engine)
    migrate()
    before = snapshot(engine)
    import app.migrate as runner
    original = runner.command.upgrade
    def injected(config, revision):
        if revision == "0002_research":
            config.attributes["connection"].execute(text("CREATE TABLE research.must_rollback(id integer)"))
            raise RuntimeError("Injected isolated M3 migration failure")
        return original(config, revision)
    monkeypatch.setattr(runner.command, "upgrade", injected)
    with pytest.raises(RuntimeError):
        migrate("0002_research")
    assert snapshot(engine) == before
    with engine.connect() as db:
        assert db.execute(text("SELECT to_regnamespace('research')")).scalar_one() is None
    monkeypatch.setattr(runner.command, "upgrade", original)
    migrate("0002_research")


# #124 review B2 round1: moved unchanged from the deleted tests/test_agent_research_regressions.py.
def test_populated_0007_upgrade_frozen_constraints_grants_and_restore(admin,monkeypatch):
    import uuid
    import os,json
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url
    from sqlalchemy.exc import DBAPIError
    from app.research_schema_contract import validate_research
    from app.restore_research import restore_candidate
    from tests.recovery_probe import signature
    database='restore_review97_'+uuid.uuid4().hex
    url=make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    with admin.connect().execution_options(isolation_level='AUTOCOMMIT')as c:c.execute(text('CREATE DATABASE '+database))
    engine=create_engine(url,hide_parameters=True)
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL',url.render_as_string(hide_password=False))
        migrate('0007_post_blocks')
        with engine.begin()as c:
            owner=c.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('777777','old-owner',true,'editor') RETURNING id")).scalar_one()
            item=c.execute(text("INSERT INTO research.items(owner_id,kind) VALUES(:owner,'document') RETURNING id"),{'owner':owner}).scalar_one()
            c.execute(text("INSERT INTO research.versions(item_id,owner_id,kind,number,title,content) VALUES(:item,:owner,'document',1,'Retained title','Retained body')"),{'item':item,'owner':owner})
            post=c.execute(text("INSERT INTO research.posts(owner_id,slug) VALUES(:owner,'review-retained') RETURNING id"),{'owner':owner}).scalar_one()
            from tests.test_posts import content
            from app.posts import payload,PostText
            body=payload(PostText(**content(content='Retained post body')))
            c.execute(text('INSERT INTO research.post_versions(post_id,number,payload) VALUES(:post,1,CAST(:payload AS jsonb))'),{'post':post,'payload':json.dumps(body)})
            before={table:[dict(row._mapping)for row in c.execute(text('SELECT * FROM research.'+table))]for table in ['versions','post_versions']}
            assert validate_research(c)=='0007_post_blocks'
        migrate('0008_version_authors');migrate('0008_version_authors')
        with engine.connect()as c:
            assert validate_research(c)=='0008_version_authors'
            for table in before:
                rows=[dict(row._mapping)for row in c.execute(text('SELECT * FROM research.'+table))]
                assert [{k:v for k,v in row.items()if not k.startswith('author_')}for row in rows]==before[table]
                assert all(row['author_kind']=='human' and row['author_conversation_id']is None and row['author_credential_id']is None for row in rows)
                for privilege in ['UPDATE','DELETE']:
                    assert not c.execute(text("SELECT has_table_privilege('anxious_api',:table,:priv)"),{'table':'research.'+table,'priv':privilege}).scalar_one()
        for table in ['versions','post_versions']:
            for sql in [f"ALTER TABLE research.{table} ALTER COLUMN author_kind DROP DEFAULT",f"ALTER TABLE research.{table} DROP CONSTRAINT {table}_author_check",f"GRANT UPDATE(author_kind) ON research.{table} TO anxious_api"]:
                with engine.connect()as c:
                    txn=c.begin()
                    try:
                        c.execute(text(sql))
                        with pytest.raises(RuntimeError):validate_research(c)
                    finally:txn.rollback()
            with engine.connect()as c:
                txn=c.begin()
                try:
                    with pytest.raises(DBAPIError):c.execute(text(f"UPDATE research.{table} SET author_kind='codex',author_conversation_id=NULL"))
                finally:txn.rollback()
        with engine.begin()as c:
            before_restore=signature(c)
            c.execute(text('REVOKE INSERT ON research.versions FROM anxious_api'))
        assert restore_candidate(url.render_as_string(hide_password=False),os.environ['API_DATABASE_PASSWORD'],database)=='0008_version_authors'
        with engine.connect()as c:
            assert validate_research(c)=='0008_version_authors'
            assert signature(c)==before_restore
    finally:
        engine.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT')as c:c.execute(text('DROP DATABASE '+database+' WITH (FORCE)'))
