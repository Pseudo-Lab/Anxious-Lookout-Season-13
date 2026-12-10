import os

import pytest
from sqlalchemy import text

from app.restore_research import restore_candidate


def test_restore_candidate_rejects_live_or_mismatched_target_without_mutation(admin):
    with admin.connect() as db:
        before = db.execute(text("SELECT version_num FROM auth.alembic_version")).scalar_one()
    with pytest.raises(ValueError):
        restore_candidate(os.environ["ADMIN_DATABASE_URL"], os.environ["API_DATABASE_PASSWORD"], "hosting_test")
    with pytest.raises(RuntimeError):
        restore_candidate(os.environ["ADMIN_DATABASE_URL"], os.environ["API_DATABASE_PASSWORD"], "restore_different_database")
    with admin.connect() as db:
        assert db.execute(text("SELECT version_num FROM auth.alembic_version")).scalar_one() == before


def test_writing_restore_retains_drafts_proposals_and_reapplies_grants(admin, monkeypatch):
    import uuid
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url
    from sqlalchemy.orm import Session
    from app.migrate import migrate
    from app.research_schema_contract import validate_research
    database = 'restore_writing_' + uuid.uuid4().hex
    url = make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    candidate = None
    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
        control.execute(text('CREATE DATABASE ' + database))
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL', url.render_as_string(hide_password=False))
        migrate('0009_research_pats')
        candidate = create_engine(url, hide_parameters=True)
        # Seed with 0009's columns only: the current ORM also maps #105's 0010 columns.
        with Session(candidate) as db, db.begin():
            owner = db.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('333333','restore-test',true,'editor') RETURNING id")).scalar_one()
            doc = db.execute(text("INSERT INTO research.items(owner_id,kind) VALUES(:owner,'document') RETURNING id"), {'owner': owner}).scalar_one()
            version = db.execute(text("INSERT INTO research.versions(item_id,owner_id,kind,number,title,content) VALUES(:item,:owner,'document',1,'Saved','Version') RETURNING id"), {'item': doc, 'owner': owner}).scalar_one()
            draft = db.execute(text("INSERT INTO research.document_drafts(owner_id,document_id,base_document_version,base_version_id,title,content) VALUES(:owner,:item,1,:version,'Draft','Retained draft') RETURNING id"), {'owner': owner, 'item': doc, 'version': version}).scalar_one()
            proposal = db.execute(text("INSERT INTO research.document_proposals(owner_id,document_id,base_document_version,base_version_id,title,content) VALUES(:owner,:item,1,:version,'Proposal','Retained proposal') RETURNING id"), {'owner': owner, 'item': doc, 'version': version}).scalar_one()
        # #105: upgrade the populated 0009 candidate to the current 0010, then restore it.
        migrate('0011_ui_feedback')
        with candidate.begin() as db:
            db.execute(text('REVOKE UPDATE ON research.document_drafts FROM anxious_api'))
        assert restore_candidate(url.render_as_string(hide_password=False), os.environ['API_DATABASE_PASSWORD'], database) == '0011_ui_feedback'
        with candidate.connect() as db:
            assert validate_research(db) == '0011_ui_feedback'
            assert db.execute(text('SELECT content,state FROM research.document_drafts WHERE id=:id'), {'id': draft}).one() == ('Retained draft', 'active')
            assert db.execute(text('SELECT content,status FROM research.document_proposals WHERE id=:id'), {'id': proposal}).one() == ('Retained proposal', 'pending')
            assert db.execute(text('SELECT count(*) FROM research.versions')).scalar_one() == 1
            assert db.execute(text('SELECT title,content,summary,bibliography FROM research.versions WHERE id=:id'), {'id': version}).one() == ('Saved', 'Version', None, None)
    finally:
        if candidate is not None: candidate.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            control.execute(text('DROP DATABASE ' + database + ' WITH (FORCE)'))


def test_posts_restore_retains_versions_and_drafts(admin, monkeypatch):
    import uuid
    from sqlalchemy import create_engine
    from sqlalchemy.engine import make_url
    from sqlalchemy.orm import Session
    from app.migrate import migrate
    from app.research import Store
    from app.posts import CreateDraft, create_draft, commit_draft
    from app.writing import DraftCommit
    from app.research_schema_contract import validate_research
    database = 'restore_posts_' + uuid.uuid4().hex
    url = make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    candidate = None
    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
        control.execute(text('CREATE DATABASE ' + database))
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL', url.render_as_string(hide_password=False))
        # Restore of the current revision: post tables are unchanged by #105's 0010, and
        # posts are seeded through the current service (posts.ready requires 0010).
        migrate('0011_ui_feedback')
        candidate = create_engine(url, hide_parameters=True)
        with Session(candidate) as db, db.begin():
            owner = db.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('444444','post-restore',true,'editor') RETURNING id")).scalar_one()
            store = Store(db, owner)
            from app.post_block_markdown import convert
            body = dict(title='Retained', content=convert('Version','fixture')[0], description='', slug='', tags=[], coverImageId=None, documentIds=[])
            initial = create_draft(store, CreateDraft(**body))
            post = commit_draft(store, initial['id'], DraftCommit(expectedDraftRevision=1))['post']
            body['content'] = convert('Unsaved words','fixture')[0]
            active = create_draft(store, CreateDraft(**body, postId=post['id'], basePostVersion=1, baseVersionId=post['latestVersion']['id']))
            # #124: no code path creates proposals; a retained pre-#124 row must survive restore until 0012.
            proposal = {'id': db.execute(text("INSERT INTO research.post_proposals(owner_id,post_id,base_post_version,base_version_id,payload) "
                "VALUES(:owner,:post,1,:version,jsonb_build_object('textProjection','Unsaved words')) RETURNING id"),
                {'owner': owner, 'post': post['id'], 'version': post['latestVersion']['id']}).scalar_one()}
        with candidate.begin() as db:
            db.execute(text('REVOKE UPDATE ON research.post_drafts FROM anxious_api'))
        assert restore_candidate(url.render_as_string(hide_password=False), os.environ['API_DATABASE_PASSWORD'], database) == '0011_ui_feedback'
        with candidate.connect() as db:
            assert validate_research(db) == '0011_ui_feedback'
            assert db.execute(text("SELECT payload->>'textProjection',state FROM research.post_drafts WHERE id=:id"), {'id': active['id']}).one() == ('Unsaved words', 'active')
            assert db.execute(text("SELECT payload->>'textProjection' FROM research.post_versions WHERE post_id=:id"), {'id': post['id']}).scalar_one() == 'Version'
            assert db.execute(text("SELECT payload->>'textProjection',status FROM research.post_proposals WHERE id=:id"), {'id': proposal['id']}).one() == ('Unsaved words', 'pending')
    finally:
        if candidate is not None: candidate.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            control.execute(text('DROP DATABASE ' + database + ' WITH (FORCE)'))
