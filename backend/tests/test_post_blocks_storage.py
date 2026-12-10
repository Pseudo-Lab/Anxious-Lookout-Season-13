"""Real DB boundary/atomic migration tests; no production connections."""
import json
import os
import uuid
from contextlib import contextmanager
import pytest
from sqlalchemy import create_engine, text, inspect
from sqlalchemy.engine import make_url
from app.migrate import migrate
from app.research import ResearchError
from tests.test_research import identity, headers
from tests.test_posts import content, make_draft, commit, ROOT

@pytest.fixture(scope='module',autouse=True)
def block_schema(schema): migrate('0007_post_blocks')

def test_json_pointer_and_markdown_old_boundary_rejected(client,admin):
    _,auth=identity(client,admin)
    bad=content();bad['content']['version']=True
    result=client.post(ROOT,json=bad,headers=headers(auth))
    assert result.status_code==422 and result.json()['error']['details']['path']=='/content/version'
    bad['content']='old markdown'
    assert client.post(ROOT,json=bad,headers=headers(auth)).status_code==422
    assert client.get(ROOT).json()['items']==[]

@contextmanager
def isolated_database(monkeypatch):
    admin=make_url(os.environ['ADMIN_DATABASE_URL']);name='restore_blocks_'+uuid.uuid4().hex
    control=create_engine(admin,isolation_level='AUTOCOMMIT')
    with control.connect() as c: c.execute(text('CREATE DATABASE '+name))
    url=admin.set(database=name)
    monkeypatch.setenv('ADMIN_DATABASE_URL',url.render_as_string(hide_password=False))
    engine=create_engine(url)
    try: yield engine
    finally:
        engine.dispose()
        with control.connect() as c: c.execute(text('DROP DATABASE '+name+' WITH (FORCE)'))
        control.dispose()

def test_migration_atomic_private_preservation_replay_and_signature(monkeypatch):
    from research_alembic.post_blocks_migration import migrate_content
    from app.post_block_markdown import convert
    from app.post_blocks import digest
    from tests.recovery_probe import signature
    with isolated_database(monkeypatch) as engine:
        migrate('0006_posts')
        with engine.begin() as c:
            before=c.execute(text('SELECT id,payload FROM research.post_versions ORDER BY id')).mappings().all()
            first=before[-1]
            damaged={**first['payload'],'content':'<script>unsupported</script>'}
            c.execute(text('UPDATE research.post_versions SET payload=CAST(:v AS jsonb) WHERE id=:id'),{'id':first['id'],'v':json.dumps(damaged)})
        with pytest.raises(ResearchError): migrate('0007_post_blocks')
        with engine.begin() as c:
            assert c.execute(text('SELECT version_num FROM research.alembic_version')).scalar_one()=='0006_posts'
            assert not inspect(c).has_table('post_markdown_backups',schema='research')
            assert c.execute(text("SELECT count(*) FROM research.post_publications WHERE jsonb_typeof(snapshot->'content')='string'")).scalar_one()==3
            c.execute(text('UPDATE research.post_versions SET payload=CAST(:v AS jsonb) WHERE id=:id'),{'id':first['id'],'v':json.dumps(first['payload'])})
        with engine.begin() as c:
            broken={**first['payload'],'documentIds':[str(uuid.uuid4())]}
            c.execute(text('UPDATE research.post_versions SET payload=CAST(:v AS jsonb) WHERE id=:id'),{'id':first['id'],'v':json.dumps(broken)})
        with pytest.raises(RuntimeError): migrate('0007_post_blocks')
        with engine.begin() as c:
            assert not inspect(c).has_table('post_markdown_backups',schema='research')
            c.execute(text('UPDATE research.post_versions SET payload=CAST(:v AS jsonb) WHERE id=:id'),{'id':first['id'],'v':json.dumps(first['payload'])})
        migrate('0007_post_blocks')
        with engine.begin() as c:
            assert c.execute(text('SELECT count(*) FROM research.post_markdown_backups')).scalar_one()==6
            assert not c.execute(text("SELECT has_table_privilege('anxious_api','research.post_markdown_backups','SELECT')")).scalar_one()
            for old in before:
                row=c.execute(text('SELECT payload FROM research.post_versions WHERE id=:id'),{'id':old['id']}).scalar_one()
                document,_=convert(old['payload']['content'],str(old['id']))
                assert row['content']==document
                assert all(row[k]==v for k,v in old['payload'].items() if k!='content')
                saved=c.execute(text("SELECT markdown,canonical_sha256 FROM research.post_markdown_backups WHERE storage_table='post_versions' AND row_id=:id"),{'id':old['id']}).one()
                assert saved.markdown==old['payload']['content'] and saved.canonical_sha256==digest(document)
            original=signature(c);migrate_content(c);assert signature(c)==original
            assert 'research.post_markdown_backups' in original
            c.execute(text("UPDATE research.post_markdown_backups SET markdown='tamper' WHERE row_id=:id"),{'id':before[0]['id']})
            with pytest.raises(RuntimeError): migrate_content(c)
        # Alembic revision replay never rewrites converted rows.
        migrate('0007_post_blocks')

def test_pre_migration_commit_replay_adapts_cached_shape_without_second_write(client,admin):
    _,auth=identity(client,admin)
    draft=make_draft(client,auth)
    key=str(uuid.uuid4());body={'expectedDraftRevision':1};path=ROOT+'/'+draft['id']+'/commit'
    result=client.post(path,json=body,headers=headers(auth,key))
    assert result.status_code==200
    cached=result.json()
    cached['draft']['content']='# Text'
    cached['post']['latestVersion']['content']='# Text'
    with admin.begin() as c:
        c.execute(text('UPDATE research.idempotency SET response=CAST(:v AS jsonb) WHERE key=CAST(:key AS uuid)'),{'v':json.dumps(cached),'key':key})
    replay=client.post(path,json=body,headers=headers(auth,key))
    assert replay.status_code==200,replay.text
    assert replay.json()['post']['latestVersion']['content']['format']=='post-blocks'
    assert replay.json()['post']['latestVersion']['number']==1


def legacy_cache(admin, owner, key, operation, body, cached):
    import hashlib
    def old(value):
        if isinstance(value,list): return [old(v) for v in value]
        if not isinstance(value,dict): return value
        return {k: '# Text' if k=='content' and isinstance(v,dict) else old(v) for k,v in value.items()}
    fingerprint=hashlib.sha256(json.dumps([operation,body],sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
    with admin.begin() as c:
        c.execute(text('UPDATE research.idempotency SET fingerprint=:fp,response=CAST(:v AS jsonb) WHERE owner_id=:owner AND key=CAST(:key AS uuid)'),
                  {'fp':fingerprint,'v':json.dumps(old(cached)),'owner':owner,'key':key})


def post_storage_snapshot(admin):
    with admin.connect() as c:
        return {table:c.execute(text(f'SELECT to_jsonb(t) FROM research.{table} t ORDER BY to_jsonb(t)::text')).scalars().all()
                for table in ('posts','post_drafts','post_versions','post_proposals','post_publications','idempotency')}


def test_v11_content_survives_draft_version_and_public_snapshot(client,admin):
    from pathlib import Path
    fixture=json.loads((Path(__file__).resolve().parents[1]/'contracts/post-blocks-v1/golden.json').read_text())
    font=next(c for c in fixture['valid'] if c['name']=='font-size-color-order-merge')
    table=next(c for c in fixture['valid'] if c['name']=='table-widths-ratio')
    raw={**font['input'],'blocks':font['input']['blocks']+table['input']['blocks']}
    expected={**font['canonical'],'blocks':font['canonical']['blocks']+table['canonical']['blocks']}
    _,auth=identity(client,admin)
    draft=make_draft(client,auth,content=raw)
    assert draft['content']==expected
    post=commit(client,auth,draft)
    assert post['latestVersion']['content']==expected
    from tests.test_post_publications import publish
    published=publish(client,auth,post)
    assert published['content']==expected
    public=client.get('/api/public/posts/'+post['latestVersion']['slug'])
    assert public.status_code==200 and public.json()['content']==expected
