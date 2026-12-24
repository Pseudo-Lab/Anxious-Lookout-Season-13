"""Review-owned #106 DB/API gate: attachments through the HTTP API, their ledger, failures of the store, public
reads and 0014.

Not run by back (unit tests only); config_tests/test_issue106_*.py covers the pure rules, the store and the transfers.
"""
import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from types import SimpleNamespace
import uuid

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session, sessionmaker
from starlette.concurrency import run_in_threadpool

from app import attachments
from app.migrate import migrate
from tests import s3_fixture
from tests.revision import ATTACHMENTS
from tests.test_policy_publication import publish as publish_document
from tests.test_post_publications import publish as publish_post
from tests.test_posts import commit, make_draft
from tests.test_research import create, headers, identity
from tests.test_research_pats import call, issue, pat_client  # noqa: F401 (fixture)

needs_attachments = pytest.mark.skipif(not ATTACHMENTS, reason='attachments need 0014')
RESEARCH = '/api/research/'
AGENT = RESEARCH + 'agent/v1/'
SECRET = '비밀 논문.pdf'


@pytest.fixture(autouse=True)
def object_directory(tmp_path, monkeypatch):
    """The directory store, configured before the application starts."""
    path = tmp_path / 'objects'
    path.mkdir()
    monkeypatch.setenv('ATTACHMENT_STORE', 'directory')
    monkeypatch.setenv('ATTACHMENT_DIRECTORY', str(path))
    return path


def pdf(content='one'):
    return b'%PDF-1.4\n' + content.encode() + b'\nstartxref\n9\n%%EOF\n'


def send(client, auth, material, data=None, name=SECRET, source=None, key=None, url=RESEARCH):
    from urllib.parse import quote
    return client.post(url + 'materials/' + material['id'] + '/attachments', content=data if data is not None else pdf(), headers={
        **(headers(auth, key) if 'Origin' in auth else {**auth, 'Idempotency-Key': key or str(uuid.uuid4())}),
        'Content-Type': 'application/pdf', 'X-Attachment-Name': quote(name, safe=''),
        **({'X-Attachment-Source': quote(source, safe='')} if source else {})})


def upload(*arguments, **options):
    result = send(*arguments, **options)
    assert result.status_code == 201, result.text
    return result.json()


def listed(client, material):
    return client.get(RESEARCH + 'materials/' + material['id'] + '/attachments').json()


def file(client, attachment):
    return client.get(RESEARCH + 'attachments/' + attachment['id'] + '/file')


def remove(client, auth, attachment):
    return client.request('DELETE', RESEARCH + 'attachments/' + attachment['id'], json={}, headers=headers(auth))


def code(reply):
    return reply.status_code, reply.json()['error']['code']


def rows(admin, query, **values):
    with admin.connect() as db:
        return [tuple(row) for row in db.execute(text(query), values)]


def ledger(admin):
    return rows(admin, 'SELECT state, size FROM research.attachment_objects ORDER BY created_at')


def names(directory):
    return sorted(path.name for path in directory.iterdir())


class Hooked:
    """The real store with something happening right after its PUT."""
    def __init__(self, store, after):
        self.store, self.after = store, after

    def __getattr__(self, name):
        return getattr(self.store, name)

    async def put(self, *arguments):
        await self.store.put(*arguments)
        after, self.after = self.after, None
        if after is not None:
            await run_in_threadpool(after)


def hook(client, after):
    service = client.app.state.attachments
    service.store = Hooked(service.store, after)


# The API ---------------------------------------------------------------------------

@needs_attachments
def test_upload_versions_download_and_delete(client, admin, object_directory):
    _, auth = identity(client, admin)
    material = create(client, auth)
    assert listed(client, material) == {'enabled': True, 'maxBytes': 20971520, 'items': []}
    first = upload(client, auth, material, source='10.1234/abc')
    assert (first['fileName'], first['version'], first['isLatest'], first['created'], first['source'], first['author']) == (SECRET, 1, True, True, '10.1234/abc', 'human')
    second = upload(client, auth, material, pdf('two'))
    other = upload(client, auth, material, pdf('three'), name='b.pdf')
    items = listed(client, material)['items']
    assert [(item['fileName'], item['version'], item['isLatest']) for item in items] == [('b.pdf', 1, True), (SECRET, 2, True), (SECRET, 1, False)]
    assert set(items[0]) >= {'id', 'materialId', 'fileName', 'version', 'isLatest', 'size', 'source', 'author', 'createdAt'}
    reply = file(client, first)
    assert reply.status_code == 200 and reply.content == pdf() and reply.headers['content-disposition'].startswith('attachment;')
    assert reply.headers['cache-control'] == 'no-store' and 'set-cookie' not in reply.headers and 'x-attachment-sha256' not in reply.headers
    assert len(names(object_directory)) == 3 and rows(admin, 'SELECT count(*) FROM research.attachment_objects') == [(3,)]
    assert remove(client, auth, second).status_code == 200 and remove(client, auth, second).status_code == 200
    assert file(client, second).status_code == 404 and names(object_directory) == sorted([first['id'], other['id']]) and len(ledger(admin)) == 2
    # The deleted number is not used again, and the earlier version is the latest one now.
    third = upload(client, auth, material, pdf('two'))
    assert third['version'] == 3 and third['id'] != second['id']
    states = client.get(RESEARCH + 'attachments', params={'ids': ','.join([first['id'], second['id'], str(uuid.uuid4()), 'x'])}).json()['items']
    assert {(state['id'], state['version'], state['deleted']) for state in states} == {(first['id'], 1, False), (second['id'], 2, True)}


@needs_attachments
def test_the_same_file_again_points_at_the_existing_one(client, admin, object_directory):
    _, auth = identity(client, admin)
    material, another = create(client, auth), create(client, auth, title='Another')
    first = upload(client, auth, material)
    again = upload(client, auth, material, name='other name.pdf')
    assert (again['id'], again['fileName'], again['created']) == (first['id'], SECRET, False) and len(names(object_directory)) == 1
    assert upload(client, auth, another)['id'] != first['id'] and len(ledger(admin)) == 2


@needs_attachments
def test_a_key_repeats_its_result_and_refuses_another_body(client, admin, object_directory):
    _, auth = identity(client, admin)
    material, key = create(client, auth), str(uuid.uuid4())
    first = upload(client, auth, material, key=key)
    assert upload(client, auth, material, key=key) == first and len(names(object_directory)) == 1
    for changes in ({'data': pdf('two')}, {'name': 'b.pdf'}, {'source': '10.1234/abc'}):
        assert code(send(client, auth, material, key=key, **changes)) == (409, 'idempotency_conflict')
    assert remove(client, auth, first).status_code == 200
    assert send(client, auth, material, key=key).status_code == 404
    stored = json.dumps(rows(admin, 'SELECT response::text FROM research.idempotency'), ensure_ascii=False)
    assert first['id'] in stored and SECRET not in stored


@needs_attachments
def test_only_the_approved_owner_reaches_a_file(client, admin, object_directory):
    _, auth = identity(client, admin)
    material = create(client, auth)
    mine = upload(client, auth, material)
    _, other = identity(client, admin, '222222')
    assert file(client, mine).status_code == remove(client, other, mine).status_code == send(client, other, material).status_code == 404
    assert client.get(RESEARCH + 'materials/' + material['id'] + '/attachments').status_code == 404
    assert client.get(RESEARCH + 'attachments', params={'ids': mine['id']}).json()['items'] == []
    _, pending = identity(client, admin, '333333', approved=False)
    assert file(client, mine).status_code == 403 and send(client, pending, material).status_code == 403
    client.cookies.clear()
    assert file(client, mine).status_code == 401 and send(client, auth, material).status_code == 401
    assert names(object_directory) == [mine['id']]


@needs_attachments
def test_requests_that_are_refused_leave_nothing(client, admin, object_directory):
    _, auth = identity(client, admin)
    material = create(client, auth)
    assert code(send(client, auth, material, b'hello')) == (415, 'unsupported_media_type')
    assert send(client, auth, material, b'%PDF-1.4\n').json()['error']['details'] == {'reason': 'pdf_incomplete'}
    assert send(client, auth, material, name='a.txt').status_code == 422 and send(client, auth, material, source='javascript:1').status_code == 422
    assert send(client, auth, material, pdf('x' * 20971520)).status_code == 413
    assert send(client, {**auth, 'X-CSRF-Token': 'wrong'}, material).status_code == 403
    assert client.request('DELETE', RESEARCH + 'materials/' + material['id'], json={'expectedVersion': 1}, headers=headers(auth)).status_code == 200
    assert send(client, auth, material).status_code == 404
    assert names(object_directory) == [] and ledger(admin) == []


# Limits ----------------------------------------------------------------------------

@needs_attachments
def test_concurrent_uploads_stop_at_the_200th_file(client, admin, object_directory):
    owner, auth = identity(client, admin)
    material = create(client, auth)
    with admin.begin() as db:
        db.execute(text("""INSERT INTO research.attachments(id,owner_id,material_id,file_name,version,size,sha256,author_kind)
            SELECT gen_random_uuid(),:owner,:material,'f'||n||'.pdf',1,1,lpad(to_hex(n),64,'0'),'human' FROM generate_series(1,199) n"""),
                   {'owner': owner, 'material': material['id']})
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda number: send(client, auth, material, pdf(str(number)), name=str(number) + '.pdf'), range(4)))
    assert sorted(reply.status_code for reply in replies) == [201, 409, 409, 409], [reply.text for reply in replies]
    assert {reply.json()['error']['code'] for reply in replies if reply.status_code == 409} == {'attachment_limit_exceeded'}
    assert len(names(object_directory)) == 1 and [state for state, _ in ledger(admin)] == ['stored']


@needs_attachments
def test_concurrent_uploads_never_pass_the_total(client, admin, object_directory):
    _, auth = identity(client, admin)
    material = create(client, auth)
    client.app.state.attachments.total = 2 * len(pdf('0'))
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda number: send(client, auth, material, pdf(str(number)), name=str(number) + '.pdf'), range(4)))
    assert sorted(reply.status_code for reply in replies) == [201, 201, 409, 409]
    assert {reply.json()['error']['code'] for reply in replies if reply.status_code == 409} == {'attachment_capacity_reached'}
    kept = [reply.json() for reply in replies if reply.status_code == 201]
    assert remove(client, auth, kept[0]).status_code == 200
    assert upload(client, auth, material, pdf('9'), name='9.pdf')['created'] and len(names(object_directory)) == 2


# Failures and races ----------------------------------------------------------------

@needs_attachments
@pytest.mark.parametrize('fault', ['drop', 'late'])
def test_a_lost_answer_is_finished_by_the_same_key(client, admin, fault):
    _, auth = identity(client, admin)
    material, key = create(client, auth), str(uuid.uuid4())
    with s3_fixture.running() as (bucket, endpoint):
        client.app.state.attachments.store = s3_fixture.storage(endpoint)
        bucket.faults['PUT'] = [fault]
        assert code(send(client, auth, material, key=key)) == (503, 'attachment_store_unavailable')
        assert listed(client, material)['items'] == [] and [state for state, _ in ledger(admin)] == ['reserved']
        done = upload(client, auth, material, key=key)
        assert done['created'] and list(bucket.objects) == [done['id']] and [method for method, _ in bucket.calls] == ['PUT', 'HEAD']
        assert [state for state, _ in ledger(admin)] == ['stored'] and file(client, done).content == pdf()
        bucket.faults['GET'] = ['refuse']
        assert code(file(client, done)) == (503, 'attachment_store_unavailable')
        assert client.get(RESEARCH + 'materials/' + material['id']).status_code == 200


@needs_attachments
def test_a_definite_refusal_leaves_no_reservation(client, admin):
    _, auth = identity(client, admin)
    material = create(client, auth)
    with s3_fixture.running() as (bucket, endpoint):
        client.app.state.attachments.store = s3_fixture.storage(endpoint, secret_key='wrong')
        assert code(send(client, auth, material)) == (503, 'attachment_store_unavailable')
        assert ledger(admin) == [] and bucket.objects == {}


@needs_attachments
def test_a_failed_deletion_keeps_its_space_until_the_file_is_gone(client, admin):
    _, auth = identity(client, admin)
    material = create(client, auth)
    with s3_fixture.running() as (bucket, endpoint):
        client.app.state.attachments.store = s3_fixture.storage(endpoint)
        done = upload(client, auth, material)
        bucket.faults['DELETE'] = ['error']
        assert remove(client, auth, done).status_code == 200 and listed(client, material)['items'] == []
        assert ledger(admin) == [('deleting', done['size'])] and list(bucket.objects) == [done['id']]
        with admin.begin() as db: db.execute(text("UPDATE research.attachment_objects SET busy_until=now()-interval '1 second'"))
        upload(client, auth, material, pdf('two'))
        assert [state for state, _ in ledger(admin)] == ['stored'] and done['id'] not in bucket.objects


@needs_attachments
def test_cleanup_during_an_upload_wins_only_once(client, admin, object_directory):
    """The reservation is taken by the cleanup while the file is on its way: nothing may be finished."""
    _, auth = identity(client, admin)
    material = create(client, auth)
    sessions = sessionmaker(admin, expire_on_commit=False)

    def expire():
        with admin.begin() as db:
            db.execute(text("UPDATE research.attachment_objects SET attempted_at=now()-interval '2 hours', busy_until=now()-interval '1 hour'"))
        assert len(attachments.claim(sessions, 10)) == 1
    hook(client, expire)
    assert code(send(client, auth, material)) == (503, 'attachment_store_unavailable')
    assert listed(client, material)['items'] == [] and [state for state, _ in ledger(admin)] == ['deleting']
    with admin.begin() as db: db.execute(text("UPDATE research.attachment_objects SET busy_until=NULL"))
    service = SimpleNamespace(store=client.app.state.attachments.store)
    assert asyncio.run(attachments.sweep(service, sessions, run_in_threadpool)) == 1
    assert ledger(admin) == [] and names(object_directory) == []


@needs_attachments
def test_a_retry_takes_over_and_the_first_attempt_adds_nothing(client, admin, object_directory):
    _, auth = identity(client, admin)
    material, key, second = create(client, auth), str(uuid.uuid4()), []

    def retry():
        assert code(send(client, auth, material, key=key)) == (429, 'attachment_busy')
        with admin.begin() as db: db.execute(text("UPDATE research.attachment_objects SET busy_until=now()-interval '1 second'"))
        second.append(upload(client, auth, material, key=key))
    hook(client, retry)
    first = upload(client, auth, material, key=key)
    assert first == second[0] and len(listed(client, material)['items']) == 1
    assert names(object_directory) == [first['id']] and [state for state, _ in ledger(admin)] == ['stored']


@needs_attachments
def test_rights_lost_during_the_transfer_end_the_upload(client, admin, object_directory):
    owner, auth = identity(client, admin)
    material = create(client, auth)

    def revoke():
        with admin.begin() as db: db.execute(text('UPDATE auth.accounts SET is_approved=false WHERE id=:owner'), {'owner': owner})
    hook(client, revoke)
    assert send(client, auth, material).status_code == 403
    assert rows(admin, 'SELECT count(*) FROM research.attachments') == [(0,)] and ledger(admin) == [] and names(object_directory) == []


@needs_attachments
def test_a_damaged_object_is_not_delivered_as_complete(client, admin, object_directory):
    _, auth = identity(client, admin)
    done = upload(client, auth, create(client, auth), pdf('x' * 300_000))
    path = object_directory / done['id']
    path.write_bytes(bytes(done['size']))
    try:
        assert file(client, done).content != pdf('x' * 300_000)
    except Exception:  # The test transport may report the missing end of the response as an error.
        pass
    path.unlink()
    assert code(file(client, done)) == (503, 'attachment_store_unavailable')


@needs_attachments
def test_inventory_and_cleanup_tool(client, admin, object_directory):
    from ops.attachment_inventory import clean, delete_unknown, inspect
    _, auth = identity(client, admin)
    material = create(client, auth)
    kept, lost, short = (upload(client, auth, material, pdf(name), name=name + '.pdf') for name in ('kept', 'lost', 'short'))
    stray = str(uuid.uuid4())
    (object_directory / stray).write_bytes(b'stray')
    (object_directory / lost['id']).unlink()
    (object_directory / short['id']).write_bytes(b'x')
    store, sessions = client.app.state.attachments.store, sessionmaker(admin, expire_on_commit=False)
    result = asyncio.run(inspect(store, sessions))
    assert (result['missing'], result['sizeMismatch'], result['unknown'], result['withoutLedger']) == ([lost['id']], [short['id']], {stray: 5}, [])
    with admin.begin() as db:
        db.execute(text("""INSERT INTO research.attachment_objects(id,owner_id,size,state,request_key,request_hash,attempted_at)
            SELECT gen_random_uuid(),owner_id,7,'reserved',gen_random_uuid(),'h',now()-interval '2 hours' FROM research.items LIMIT 1"""))
    assert len(asyncio.run(inspect(store, sessions))['cleanupDue']) == 1
    cleaned = asyncio.run(clean(store, sessions))
    assert (cleaned['removed'], cleaned['cleanupDue'], cleaned['unknown']) == (1, [], {stray: 5})  # an unknown object stays
    with pytest.raises(RuntimeError): asyncio.run(delete_unknown(store, sessions, kept['id']))
    assert asyncio.run(delete_unknown(store, sessions, stray)) == {'deleted': stray}
    assert names(object_directory) == sorted([kept['id'], short['id']])


# Agents ----------------------------------------------------------------------------

@needs_attachments
def test_agent_uploads_registers_text_and_reads_it(pat_client, admin, object_directory):
    client = pat_client
    _, auth = identity(client, admin)
    material, issued = create(client, auth), issue(client, auth)
    token, bearer = issued['token'], {'Authorization': 'Bearer ' + issued['token']}
    done = upload(client, bearer, material, url=AGENT)
    assert (done['author'], done['version'], done['sha256']) == ('agent', 1, hashlib.sha256(pdf()).hexdigest())
    reply = client.get(AGENT + 'attachments/' + done['id'] + '/file', headers=bearer)
    assert reply.content == pdf() and reply.headers['x-attachment-sha256'] == done['sha256']

    def tool(name, status=200, **body):
        result = call(client, token, name, body)
        assert result.status_code == status, result.text
        return result.json()
    listing = tool('research_attachments', materialId=material['id'], withoutText=True)
    assert [(item['id'], item['textPages'], item['pageCount']) for item in listing['items']] == [(done['id'], 0, None)]
    save = {'mutationId': str(uuid.uuid4()), 'attachmentId': done['id'], 'pageCount': 60,
            'pages': [{'page': page, 'text': '쪽 %d' % page} for page in range(1, 31)] + [{'page': 40, 'text': ''}]}
    saved = tool('research_attachment_text_save', **save)
    assert (saved['savedPages'], saved['textPages'], saved['pageCount']) == (31, 31, 60) and tool('research_attachment_text_save', **save) == saved
    assert tool('research_attachments', withoutText=True)['items'] == []
    tool('research_attachment_text_save', mutationId=str(uuid.uuid4()), attachmentId=done['id'], pages=[{'page': 1, 'text': '고침'}])
    shown = tool('research_attachment_text', attachmentId=done['id'])
    assert len(shown['pages']) == 20 and shown['pages'][0] == {'page': 1, 'text': '고침'} and shown['nextPage'] == 21
    assert tool('research_attachment_text', attachmentId=done['id'], fromPage=30, toPage=39)['nextPage'] == 40
    assert rows(admin, 'SELECT text_pages, text_characters, text_bytes FROM research.attachments') == \
        rows(admin, 'SELECT count(*)::int, sum(length(text))::int, sum(octet_length(text))::int FROM research.attachment_pages')
    refused = {'mutationId': str(uuid.uuid4()), 'attachmentId': done['id']}
    assert tool('research_attachment_text_save', 422, **refused, pages=[{'page': 1, 'text': 'x' * 50_001}])['error']['details']['reason'] == 'page_too_long'
    tool('research_attachment_text_save', 422, **refused, pages=[{'page': 1, 'text': 'a'}], pageCount=39)
    client.app.state.attachments.text_total = 10
    assert tool('research_attachment_text_save', 409, **refused, pages=[{'page': 2, 'text': 'x' * 500}])['error']['code'] == 'attachment_text_capacity_reached'
    assert remove(client, auth, done).status_code == 200 and rows(admin, 'SELECT count(*) FROM research.attachment_pages') == [(0,)]
    tool('research_attachment_text', 404, attachmentId=done['id'])
    audit = rows(admin, "SELECT operation, status, summary::text FROM research.pat_audit WHERE operation LIKE 'research_attachment%'")
    assert [row[1] for row in audit if row[0] == 'research_attachment_download'] == ['succeeded']
    assert ('research_attachment_upload', 'succeeded') in {row[:2] for row in audit} and ('research_attachment_download', 'succeeded') in {row[:2] for row in audit}
    assert all(private not in str(audit) for private in (SECRET, '고침', token))


@needs_attachments
def test_a_download_is_audited_once_by_its_outcome(pat_client, admin, object_directory):
    client = pat_client
    _, auth = identity(client, admin)
    done = upload(client, auth, create(client, auth), pdf('x' * 300_000))
    agent = {'Authorization': 'Bearer ' + issue(client, auth)['token']}
    path, service = object_directory / done['id'], client.app.state.attachments

    def ended(status=None):
        """(status, code) of the audit entries that one download adds."""
        known = {row[0] for row in rows(admin, 'SELECT id FROM research.pat_audit')}
        try:
            reply = client.get(AGENT + 'attachments/' + done['id'] + '/file', headers=agent)
            assert status in (None, reply.status_code)
        except Exception:  # The test transport may report the missing end of the response as an error.
            assert status is None
        found = rows(admin, "SELECT id, status, summary->>'code', summary->'target'->>'id' FROM research.pat_audit WHERE operation='research_attachment_download'")
        return [row[1:] for row in found if row[0] not in known]
    assert ended(200) == [('succeeded', None, done['id'])]
    total, service.downloads.total = service.downloads.total, 0
    assert ended(429) == [('failed', 'attachment_busy', done['id'])]
    service.downloads.total = total
    path.write_bytes(bytes(done['size']))
    assert ended() == [('failed', 'attachment_store_unavailable', done['id'])]  # broke off after the headers
    path.unlink()
    assert ended(503) == [('failed', 'attachment_store_unavailable', done['id'])]


@needs_attachments
def test_a_token_revoked_during_the_transfer_ends_the_upload(pat_client, admin, object_directory):
    client = pat_client
    _, auth = identity(client, admin)
    material, issued = create(client, auth), issue(client, auth)

    def revoke():
        with admin.begin() as db: db.execute(text('UPDATE research.credentials SET revoked_at=now()'))
    hook(client, revoke)
    assert send(client, {'Authorization': 'Bearer ' + issued['token']}, material, url=AGENT).status_code == 401
    assert ledger(admin) == [] and names(object_directory) == [] and rows(admin, 'SELECT count(*) FROM research.attachments') == [(0,)]


# Evidence and lint -----------------------------------------------------------------

@needs_attachments
def test_relation_evidence_cites_a_page_and_keeps_it_after_deletion(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    material, other = create(client, auth), create(client, auth, title='Other')
    document = create(client, auth, 'documents')
    mine, foreign = upload(client, auth, material), upload(client, auth, other, pdf('two'))

    def relate(attachment, page=12):
        return client.post(RESEARCH + 'relations', headers=headers(auth), json={
            'source': {'type': 'document', 'id': document['id']}, 'target': {'type': 'material', 'id': material['id']}, 'kind': 'supports',
            'description': '근거', 'evidence': [{'itemId': material['id'], 'versionId': material['latestVersion']['id'],
                                              'attachment': {'id': attachment, 'page': page}}]})
    for wrong in (foreign['id'], str(uuid.uuid4())):
        assert relate(wrong).json()['error']['details'] == {'reason': 'evidence_attachment_mismatch'}
    relation = relate(mine['id'])
    assert relation.status_code == 201, relation.text
    relation = relation.json()
    assert relation['evidence'][0]['attachment'] == {'id': mine['id'], 'page': 12, 'fileName': SECRET, 'version': 1, 'deleted': False}
    version = client.patch(RESEARCH + 'documents/' + document['id'], headers=headers(auth), json={
        'title': 'Draft', 'content': '[p.3](attachment:' + mine['id'] + '#page=3)', 'expectedVersion': 1})
    assert version.status_code == 200, version.text
    assert remove(client, auth, mine).status_code == 200
    changed = client.patch(RESEARCH + 'relations/' + relation['id'], headers=headers(auth), json={
        'kind': 'supports', 'description': '고친 이유', 'expectedVersion': relation['version'],
        'evidence': [{'itemId': material['id'], 'versionId': material['latestVersion']['id'], 'attachment': {'id': mine['id'], 'page': 12}}]})
    assert changed.status_code == 200 and changed.json()['evidence'][0]['attachment']['deleted'] is True, changed.text
    token = issue(client, auth)['token']
    found = [item for item in call(client, token, 'research_lint', {}).json()['items'] if item['code'] == 'missing_attachment']
    assert [(item['attachmentId'], item['page'], item['deleted']) for item in found] == [(mine['id'], 3, True)]


# Public ----------------------------------------------------------------------------

@needs_attachments
def test_public_documents_and_posts_show_pages_only_old_releases_included(client, admin):
    _, auth = identity(client, admin)
    material = create(client, auth)
    attached = upload(client, auth, material)
    link = 'attachment:' + attached['id']
    document = create(client, auth, 'documents', content='본문 [' + SECRET + ' p.3](' + link + '#page=3) 끝')
    release = publish_document(client, auth, document)
    shown = client.get('/api/public/documents/' + document['id'])
    assert '본문 p.3 끝' in shown.text and attached['id'] not in shown.text and SECRET not in shown.text
    post = commit(client, auth, make_draft(client, auth, content='찾을글 본문', tags=['역사']))
    published = publish_post(client, auth, post)
    # A release stored before #106 can hold the address itself: in its text, title and tags.
    with admin.begin() as db:
        snapshot = db.execute(text('SELECT snapshot FROM research.post_publications')).scalar_one()
        snapshot['content']['blocks'][0]['runs'] = [{'text': '비밀논문', 'marks': [], 'link': link + '#page=5'}, {'text': ' 찾을글', 'marks': []}]
        snapshot.update(textProjection='비밀논문 찾을글', title='제목 ' + link + '#page=2', tags=['역사', link])
        db.execute(text('UPDATE research.post_publications SET snapshot=CAST(:value AS jsonb)'), {'value': json.dumps(snapshot)})
        db.execute(text("UPDATE research.publications SET snapshot=jsonb_set(CAST(snapshot AS jsonb),'{content}',to_jsonb(CAST(:value AS text)))"),
                   {'value': '옛 [' + SECRET + '](' + link + '#page=4)'})
    client.cookies.clear()
    pages = [client.get(path) for path in ('/api/public/documents/' + document['id'], '/api/public/releases/' + release['id'], '/api/public/documents',
                                           '/api/public/posts', '/api/public/posts/' + published['slug'], '/api/public/post-tags')]
    assert all(page.status_code == 200 for page in pages), [page.text for page in pages]
    assert all(private not in page.text for page in pages for private in (attached['id'], SECRET, '비밀논문'))
    assert '옛 p.4' in pages[0].text and '제목 p.2' in pages[3].text and [item['tag'] for item in pages[5].json()['items']] == ['역사']

    def search(**query):
        value = client.get('/api/public/posts', params=query).json()
        assert value['total'] == len(value['items'])
        return value['total']
    assert search(q='찾을글') == search(q='p.5') == search(q='제목 p.2') == search(tag='역사') == 1
    assert search(q='비밀논문') == search(q=attached['id']) == search(tag=link) == 0


FORMS = {  # name: (text, what readers see, or None when publishing is refused)
    'crlf': ('[%(name)s][r]\r\n\r\n[r]: attachment:%(id)s#page=12\r\n다음 문장', 'p.12'),
    'cr': ('[%(name)s][r]\r\r[r]: attachment:%(id)s#page=12\r다음 문장', 'p.12'),
    'escaped label': ('[%(name)s][r\\]x]\n\n[r\\]x]: attachment:%(id)s#page=12', 'p.12'),
    'states': ('[%(name)s](https://e.org/api/research/attachments?ids=%(id)s) 끝', '첨부 끝'),
    'long title': ('[%(name)s][r]\n\n[r]: <attachment:%(id)s#page=12> "' + '가' * 1001 + '"', None),
    'no definition': ('[%(name)s][r]\n\n[r]: attachment:%(id)s "x" y', None),
}


@needs_attachments
@pytest.mark.parametrize('form', FORMS)
def test_a_reference_is_replaced_as_a_whole_or_not_published(client, admin, form):
    _, auth = identity(client, admin)
    attached = upload(client, auth, create(client, auth))
    text_, shown = FORMS[form][0] % {'name': SECRET, 'id': attached['id']}, FORMS[form][1]
    document = create(client, auth, 'documents', content=text_)
    root = RESEARCH + 'documents/' + document['id']
    if shown is None:
        for reply in (client.get(root + '/publication-preview'),
                      client.post(root + '/publications', json={'versionId': document['latestVersion']['id'], 'expectedVersion': document['version'],
                                                                'previewToken': '0' * 64}, headers=headers(auth))):
            assert code(reply) == (422, 'validation_error')
            assert reply.json()['error']['details'] == {'reason': 'attachment_reference_unresolved', 'item': {'type': 'document', 'id': document['id']}}
        assert rows(admin, 'SELECT count(*) FROM research.publications') == [(0,)]
    else:
        release = publish_document(client, auth, document)
        for path in ('/api/public/documents/' + document['id'], '/api/public/releases/' + release['id']):
            page = client.get(path)
            assert page.json()['content'].startswith(shown) and attached['id'] not in page.text and SECRET not in page.text
    # A release that was stored before the rule.
    plain = create(client, auth, 'documents', content='본문')
    old = publish_document(client, auth, plain)
    with admin.begin() as db:
        db.execute(text("UPDATE research.publications SET snapshot=jsonb_set(CAST(snapshot AS jsonb),'{content}',to_jsonb(CAST(:value AS text))) WHERE id=:id"),
                   {'value': text_, 'id': old['id']})
    for path in ('/api/public/documents/' + plain['id'], '/api/public/releases/' + old['id']):
        page = client.get(path)
        assert page.status_code == 200 and attached['id'] not in page.text and SECRET not in page.text
        assert page.json()['content'].startswith(shown or '첨부 참조를 확인할 수 없어')


@needs_attachments
@pytest.mark.parametrize('form', ['plain', 'states', 'encoded hyphen', 'encoded query', 'encoded letter'])
def test_a_search_finds_old_posts_by_their_public_text_only(client, admin, form):
    _, auth = identity(client, admin)
    attached = upload(client, auth, create(client, auth))['id']
    base = 'https://e.org/api/research/attachments'
    address = {'plain': base + '/' + attached, 'states': base + '?ids=x,' + attached, 'encoded hyphen': base + '/' + attached.replace('-', '%2D'),
               'encoded query': base + '%3Fids=' + attached, 'encoded letter': base.replace('api', '%61pi') + '/' + attached}[form]
    for name in ('하나', '둘'):  # The second release stays as it is.
        published = publish_post(client, auth, commit(client, auth, make_draft(client, auth, title=name, slug='s-' + str(uuid.uuid4())[:8], content='찾을글 본문')))
        if name == '하나': old = published
    with admin.begin() as db:
        snapshot = db.execute(text('SELECT snapshot FROM research.post_publications WHERE id=:id'), {'id': old['id']}).scalar_one()
        snapshot['content']['blocks'][0]['runs'] = [{'text': '숨긴이름', 'marks': [], 'link': address + ('&' if '?' in address else '?') + 'page=7'},
                                                    {'text': ' 찾을글', 'marks': []}]
        snapshot.update(textProjection='숨긴이름 찾을글', title='숨긴제목 attachment:' + attached + '#page=8' if form == 'plain' else '하나')
        db.execute(text('UPDATE research.post_publications SET snapshot=CAST(:value AS jsonb) WHERE id=:id'), {'value': json.dumps(snapshot), 'id': old['id']})
    client.cookies.clear()

    def search(q):
        reply = client.get('/api/public/posts', params={'q': q})
        value = reply.json()
        assert value['total'] == len(value['items']) and '숨긴이름' not in reply.text and attached not in reply.text
        return value['total']
    assert [search(q) for q in ('숨긴이름', attached, '%2D')] == [0, 0, 0]
    assert [search(q) for q in ('p.7', 'p.7 찾을글', '찾을글', '둘')] == [1, 1, 2, 1]
    if form == 'plain': assert (search('p.8'), search('숨긴제목 p.8'), search('attachment:')) == (1, 1, 0)


@needs_attachments
def test_a_state_address_counts_in_sources_and_old_posts(client, admin):
    _, auth = identity(client, admin)
    attached = upload(client, auth, create(client, auth))
    address = 'https://e.org/api/research/attachments?ids=' + str(uuid.uuid4()) + ',' + attached['id']
    refused = client.post(RESEARCH + 'materials', json={'title': 'M', 'content': 'c', 'sourceUrl': address, 'collectedAt': '2026-12-01T00:00:00Z',
                                                        'contentKind': 'full'}, headers=headers(auth))
    assert code(refused) == (422, 'validation_error')
    published = publish_post(client, auth, commit(client, auth, make_draft(client, auth, content='찾을글 본문', tags=['역사'])))
    with admin.begin() as db:
        snapshot = db.execute(text('SELECT snapshot FROM research.post_publications')).scalar_one()
        snapshot['content']['blocks'][0]['runs'] = [{'text': '비밀논문', 'marks': [], 'link': address}, {'text': ' 찾을글', 'marks': []}]
        snapshot.update(textProjection='비밀논문 찾을글', tags=['역사', address[:50] + attached['id']])
        db.execute(text('UPDATE research.post_publications SET snapshot=CAST(:value AS jsonb)'), {'value': json.dumps(snapshot)})
    client.cookies.clear()
    for path in ('/api/public/posts', '/api/public/posts/' + published['slug'], '/api/public/post-tags'):
        page = client.get(path)
        assert page.status_code == 200 and attached['id'] not in page.text and '비밀논문' not in page.text
    assert [client.get('/api/public/posts', params={'q': q}).json()['total'] for q in ('찾을글', '첨부 찾을글', '비밀논문', attached['id'])] == [1, 1, 0, 0]


# Revisions -------------------------------------------------------------------------

@pytest.mark.skipif(ATTACHMENTS, reason='runs with TEST_RESEARCH_REVISION=0013_post_comments')
def test_attachments_are_off_before_0014_and_the_rest_works(client, admin):
    _, auth = identity(client, admin)
    material = create(client, auth)
    assert listed(client, material) == {'enabled': False, 'maxBytes': 20971520, 'items': []}
    assert client.get(RESEARCH + 'attachments', params={'ids': str(uuid.uuid4())}).json() == {'enabled': False, 'items': []}
    assert code(send(client, auth, material)) == (409, 'attachments_disabled')
    assert client.get(RESEARCH + 'materials/' + material['id']).status_code == 200


@needs_attachments
def test_without_a_store_names_stay_and_deletion_waits(client, admin, object_directory):
    _, auth = identity(client, admin)
    material = create(client, auth)
    done = upload(client, auth, material)
    client.app.state.attachments.store = None
    assert listed(client, material)['enabled'] is False and len(listed(client, material)['items']) == 1
    assert code(send(client, auth, material, pdf('two'))) == code(file(client, done)) == (409, 'attachments_disabled')
    assert remove(client, auth, done).status_code == 200 and names(object_directory) == [done['id']]
    assert [state for state, _ in ledger(admin)] == ['deleting']


def test_0014_on_a_populated_0013_database_and_restore(admin, monkeypatch):
    from app.research import MaterialInput, Store
    from app.research_schema_contract import validate_research
    from app.restore_research import restore_candidate
    database = 'restore_attachments_' + uuid.uuid4().hex
    url = make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    engine = create_engine(url, hide_parameters=True)
    kept = ('items', 'versions', 'idempotency')
    added = ('attachment_objects', 'attachments', 'attachment_pages')

    def content(*tables):
        with engine.connect() as db:
            return {name: sorted(str(tuple(row)) for row in db.execute(text('SELECT * FROM research.' + name))) for name in tables}

    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
        control.execute(text('CREATE DATABASE ' + database))
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL', url.render_as_string(hide_password=False))
        migrate('0013_post_comments')
        with Session(engine) as db, db.begin():
            owner = db.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('106106','attachments',true,'editor') RETURNING id")).scalar_one()
            material = Store(db, owner).create_item('material', MaterialInput(title='Kept', content='Kept text', sourceUrl='https://example.com/a',
                                                                              collectedAt='2026-12-01T00:00:00Z', contentKind='excerpt'))
        before = content(*kept)
        migrate('0014_material_attachments')
        assert content(*kept) == before and content(*added) == {name: [] for name in added}
        with engine.connect() as db: assert validate_research(db) == '0014_material_attachments'
        with engine.begin() as db:
            values = {'id': uuid.uuid4(), 'owner': owner, 'material': material['id'], 'hash': 'a' * 64}
            db.execute(text("INSERT INTO research.attachment_objects(id,owner_id,size,state) VALUES(:id,:owner,5,'stored')"), values)
            db.execute(text("""INSERT INTO research.attachments(id,owner_id,material_id,file_name,version,size,sha256,author_kind,text_pages,text_characters,text_bytes)
                VALUES(:id,:owner,:material,'a.pdf',1,5,:hash,'human',1,1,1)"""), values)
            db.execute(text("INSERT INTO research.attachment_pages(attachment_id,page,text) VALUES(:id,1,'a')"), values)
        stored = content(*added)
        with engine.begin() as db:
            db.execute(text('REVOKE ALL ON research.attachment_objects,research.attachments,research.attachment_pages FROM anxious_api'))
        with engine.connect() as db, pytest.raises(RuntimeError): validate_research(db)
        assert restore_candidate(url.render_as_string(hide_password=False), os.environ['API_DATABASE_PASSWORD'], database) == '0014_material_attachments'
        with engine.connect() as db: assert validate_research(db) == '0014_material_attachments'
        assert content(*added) == stored
        migrate('0013_post_comments')  # never lowers the marker
        with engine.connect() as db: assert validate_research(db) == '0014_material_attachments'
    finally:
        engine.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            control.execute(text('DROP DATABASE ' + database + ' WITH (FORCE)'))
