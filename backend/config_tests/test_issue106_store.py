"""#106 object store and transfers without a database: signatures, a local signature-checking bucket, slots, spool,
download integrity and the operator tools' comparison."""
import asyncio
from datetime import datetime, timezone
import hashlib
import io
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from app import attachment_store, attachment_transfer
from app.attachment_files import CHUNK
from app.attachment_store import (DirectoryStorage, ObjectMissing, ObjectStorage, StoreRefused, StoreUnavailable,
                                  configured_store, sign)
from app.attachment_transfer import Download, Slots, receive
from app.attachments import Attachments
from app.research import ResearchError
from tests.s3_fixture import running, storage

PDF = b'%PDF-1.7\n' + b'x' * (3 * CHUNK) + b'\nstartxref\n9\n%%EOF\n'


def run(action):
    return asyncio.run(action)


def sha(data):
    return hashlib.sha256(data).hexdigest()


async def content(store, identity):
    async with store.open(identity) as (length, chunks):
        return length, b''.join([chunk async for chunk in chunks])


# Signature Version 4: the worked examples of the Amazon S3 API reference ---------

VECTOR = dict(region='us-east-1', access_key='AKIAIOSFODNN7EXAMPLE', secret_key='wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
              at=datetime(2013, 5, 24, tzinfo=timezone.utc))
HOST = 'examplebucket.s3.amazonaws.com'


@pytest.mark.parametrize('method,path,query,headers,payload,signature', [
    ('GET', '/test.txt', {}, {'Range': 'bytes=0-9'}, b'', 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41'),
    ('PUT', '/test%24file.text', {}, {'Date': 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY'},
     b'Welcome to Amazon S3.', '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd'),
    ('GET', '/', {'lifecycle': ''}, {}, b'', 'fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543'),
    ('GET', '/', {'prefix': 'J', 'max-keys': '2'}, {}, b'', '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7'),
])
def test_signature_matches_the_published_examples(method, path, query, headers, payload, signature):
    sent = sign(method, HOST, path, query, headers, sha(payload), **VECTOR)
    assert sent['Authorization'].endswith(',Signature=' + signature)
    assert VECTOR['secret_key'] not in repr(sent)


# Object store over HTTP ----------------------------------------------------------

def test_object_round_trip_is_signed_and_streamed():
    async def scenario(store):
        identity = uuid4()
        assert await store.size(identity) is None
        await store.put(identity, io.BytesIO(PDF), len(PDF), sha(PDF))
        assert await store.size(identity) == len(PDF)
        assert await content(store, identity) == (len(PDF), PDF)
        assert await store.listing() == {str(identity): len(PDF)}
        await store.delete(identity)
        await store.delete(identity)
        assert await store.listing() == {}
        with pytest.raises(ObjectMissing): await content(store, identity)
    with running() as (bucket, endpoint):
        run(scenario(storage(endpoint)))
        assert [method for method, _ in bucket.calls][:3] == ['HEAD', 'PUT', 'HEAD']


@pytest.mark.parametrize('changes', [{'secret_key': 'wrong'}, {'region': 'other-1'}, {'access_key': 'other'}])
def test_a_wrong_key_changes_nothing_and_is_a_definite_refusal(changes):
    with running() as (bucket, endpoint):
        store = storage(endpoint, **changes)
        with pytest.raises(StoreRefused) as caught: run(store.put(uuid4(), io.BytesIO(PDF), len(PDF), sha(PDF)))
        assert bucket.objects == {} and str(caught.value) == 'status 403'
        assert 'fixture-secret' not in repr(store) and 'fixture-access' not in repr(store)


@pytest.mark.parametrize('fault,stored', [('drop', True), ('late', True), ('error', False)])
def test_an_unanswered_put_is_unknown_not_refused(fault, stored):
    with running() as (bucket, endpoint):
        bucket.faults['PUT'] = [fault]
        with pytest.raises(StoreUnavailable) as caught: run(storage(endpoint).put(uuid4(), io.BytesIO(PDF), len(PDF), sha(PDF)))
        assert not isinstance(caught.value, StoreRefused) and bool(bucket.objects) is stored


def test_an_unreachable_store_received_nothing():
    with running() as (_, endpoint):
        pass
    with pytest.raises(StoreRefused): run(storage(endpoint).put(uuid4(), io.BytesIO(PDF), len(PDF), sha(PDF)))


def test_put_has_a_total_time_limit(monkeypatch):
    monkeypatch.setattr(attachment_store, 'PUT_SECONDS', 0.1)
    with running() as (bucket, endpoint):
        bucket.faults['PUT'] = ['slow']
        with pytest.raises(StoreUnavailable) as caught: run(storage(endpoint).put(uuid4(), io.BytesIO(PDF), len(PDF), sha(PDF)))
        assert not isinstance(caught.value, StoreRefused)


def test_listing_follows_pages():
    with running() as (bucket, endpoint):
        bucket.objects.update({'object-' + str(number): bytes(number) for number in range(7)})
        bucket.page = 3
        assert run(storage(endpoint).listing()) == {'object-' + str(number): number for number in range(7)}
        assert sum(method == 'GET' for method, _ in bucket.calls) == 3


def test_delete_trusts_a_404_only_after_a_working_listing(monkeypatch):
    """Oracle may answer 404 for missing rights; the ledger row must stay then."""
    identity = uuid4()

    def transport(listing):
        def answer(request):
            if request.method == 'DELETE': return httpx.Response(404)
            return listing(request)
        return httpx.MockTransport(answer)
    real = httpx.AsyncClient

    def page(text):
        async def chunks(): yield text.encode()
        return httpx.Response(200, content=chunks())
    body = '<ListBucketResult><IsTruncated>false</IsTruncated>{}</ListBucketResult>'
    row = '<Contents><Key>' + str(identity) + '</Key><Size>3</Size></Contents>'
    for listing, gone in ((lambda request: httpx.Response(404), False), (lambda request: page(body.format(row)), False),
                          (lambda request: page(body.format('')), True)):
        monkeypatch.setattr(attachment_store.httpx, 'AsyncClient', lambda listing=listing, **options: real(transport=transport(listing)))
        store = storage('https://store.invalid')
        if gone: run(store.delete(identity))
        else:
            with pytest.raises(StoreUnavailable): run(store.delete(identity))


def test_redirects_and_proxies_are_not_followed(monkeypatch):
    seen = {}
    real = httpx.AsyncClient

    def client(**options):
        seen.update(options)
        return real(transport=httpx.MockTransport(lambda request: httpx.Response(307, headers={'Location': 'https://elsewhere.invalid'})))
    monkeypatch.setattr(attachment_store.httpx, 'AsyncClient', client)
    with pytest.raises(StoreRefused): run(storage('https://store.invalid').size(uuid4()))
    assert seen['follow_redirects'] is False and seen['trust_env'] is False


def test_directory_store_behaves_the_same(tmp_path):
    async def scenario(store):
        identity = uuid4()
        await store.put(identity, io.BytesIO(PDF), len(PDF), sha(PDF))
        with pytest.raises(StoreRefused): await store.put(identity, io.BytesIO(PDF), len(PDF), sha(PDF))
        assert await store.size(identity) == len(PDF) and await content(store, identity) == (len(PDF), PDF)
        assert await store.listing() == {str(identity): len(PDF)}
        await store.delete(identity); await store.delete(identity)
        assert await store.size(identity) is None and await store.listing() == {}
        with pytest.raises(ObjectMissing): await content(store, identity)
    run(scenario(DirectoryStorage(tmp_path)))


# Settings ------------------------------------------------------------------------

@pytest.fixture
def environment(monkeypatch, tmp_path):
    for name in ('ATTACHMENT_STORE', 'ATTACHMENT_DIRECTORY', 'APP_ENV', *attachment_store.STORE_SETTINGS,
                 *(name + '_FILE' for name in attachment_store.STORE_SETTINGS)):
        monkeypatch.delenv(name, raising=False)

    def configure(**values):
        for name, value in values.items():
            if value is None: monkeypatch.delenv(name, raising=False)
            else: monkeypatch.setenv(name, value)
    (tmp_path / 'access').write_text('access\n'); (tmp_path / 'secret').write_text('secret\n')
    configure.complete = dict(ATTACHMENT_STORE='oci', ATTACHMENT_ENDPOINT='https://ns.compat.objectstorage.ap-seoul-1.oci.customer-oci.com',
                              ATTACHMENT_REGION='ap-seoul-1', ATTACHMENT_BUCKET='anxious-attachments',
                              ATTACHMENT_ACCESS_KEY_FILE=str(tmp_path / 'access'), ATTACHMENT_SECRET_KEY_FILE=str(tmp_path / 'secret'))
    return configure


def test_no_setting_means_off_and_a_complete_one_means_on(environment):
    assert configured_store() is None
    environment(ATTACHMENT_STORE='')  # as compose passes an unset variable
    assert configured_store() is None
    environment(**environment.complete)
    store = configured_store()
    assert isinstance(store, ObjectStorage) and store.access_key == 'access' and store.secret_key == 'secret'


@pytest.mark.parametrize('change', [
    {'ATTACHMENT_STORE': None}, {'ATTACHMENT_STORE': 's3'}, {'ATTACHMENT_STORE': 'directory'}, {'ATTACHMENT_ENDPOINT': None},
    {'ATTACHMENT_ENDPOINT': 'http://ns.example'}, {'ATTACHMENT_ENDPOINT': 'https://ns.example/path'}, {'ATTACHMENT_ENDPOINT': 'https://u:p@ns.example'},
    {'ATTACHMENT_ENDPOINT': 'http://127.0.0.1:9'}, {'ATTACHMENT_REGION': 'Seoul 1'}, {'ATTACHMENT_BUCKET': 'a/b'}, {'ATTACHMENT_BUCKET': None},
    {'ATTACHMENT_SECRET_KEY_FILE': None}, {'ATTACHMENT_SECRET_KEY_FILE': '/nowhere/key'}])
def test_partial_or_invalid_settings_stop_the_start(environment, change):
    environment(**{**environment.complete, **change})
    with pytest.raises((ValueError, OSError)): configured_store()


def test_the_directory_store_is_for_tests_only(environment, tmp_path):
    environment(ATTACHMENT_STORE='directory', ATTACHMENT_DIRECTORY=str(tmp_path))
    with pytest.raises(ValueError): configured_store()
    environment(APP_ENV='test')
    assert configured_store() == DirectoryStorage(tmp_path)


@pytest.mark.parametrize('name,value', [('ATTACHMENT_TOTAL_BYTES', '0'), ('ATTACHMENT_TOTAL_BYTES', '10GB'),
                                        ('ATTACHMENT_TEXT_TOTAL_BYTES', '-1'), ('ATTACHMENT_SPOOL_DIR', '/nowhere')])
def test_invalid_limits_stop_the_start(environment, name, value):
    environment(**{name: value})
    with pytest.raises(ValueError): Attachments.load()


# Slots ---------------------------------------------------------------------------

def test_slots_are_bounded_in_total_and_per_user_and_come_back(monkeypatch):
    monkeypatch.setattr(attachment_transfer, 'WAIT', 0.15)

    async def scenario():
        slots, release, entered = Slots(3, 2), asyncio.Event(), []

        async def use(owner):
            async with slots.hold(owner):
                entered.append(owner)
                await release.wait()
        tasks = [asyncio.create_task(use(owner)) for owner in ('a', 'a', 'b')]
        await asyncio.sleep(0.01)
        assert entered == ['a', 'a', 'b']
        for owner in ('a', 'c'):  # a has its share, c finds the service full
            with pytest.raises(ResearchError) as caught:
                async with slots.hold(owner): pass
            assert (caught.value.code, caught.value.status, caught.value.details) == ('attachment_busy', 429, {'retryAfterSeconds': 10})
        waiting = asyncio.create_task(use('a'))
        await asyncio.sleep(0.02)
        release.set()
        await asyncio.gather(*tasks, waiting)
        assert entered == ['a', 'a', 'b', 'a'] and not slots.users

        async def failing():
            async with slots.hold('a'): raise RuntimeError()
        with pytest.raises(RuntimeError): await failing()
        assert not slots.users
    run(scenario())


# Receiving -----------------------------------------------------------------------

def request_of(chunks, pause=None):
    from starlette.requests import Request
    remaining = list(chunks)

    async def body():
        if not remaining: await asyncio.sleep(pause or 60)
        chunk = remaining.pop(0)
        if chunk is None: return {'type': 'http.disconnect'}
        return {'type': 'http.request', 'body': chunk, 'more_body': bool(remaining) or pause is not None}
    return Request({'type': 'http', 'method': 'POST', 'headers': []}, body)


def refused(chunks, declared, directory, pause=None):
    with pytest.raises(ResearchError) as caught: run(receive(request_of(chunks, pause), declared, directory))
    return caught.value


def test_a_body_is_spooled_and_hashed_without_a_name(tmp_path):
    async def scenario():
        return await receive(request_of([PDF[:10], PDF[10:]]), len(PDF), str(tmp_path))
    spool = run(scenario())
    assert (spool.size, spool.hash.hexdigest()) == (len(PDF), sha(PDF)) and list(tmp_path.iterdir()) == []
    spool.stream.close()


def test_bodies_that_stop_or_lie_are_refused(tmp_path, monkeypatch):
    monkeypatch.setattr(attachment_transfer, 'IDLE', 0.05)
    assert refused([PDF[:100]], len(PDF), str(tmp_path), pause=5).code == 'upload_timeout'
    assert refused([PDF[:100], None], len(PDF), str(tmp_path)).status == 408
    assert refused([PDF], len(PDF) + 1, str(tmp_path)).details == {'field': 'contentLength'}
    monkeypatch.setattr(attachment_transfer, 'LIMIT', len(PDF) - 1)
    assert refused([PDF], len(PDF), str(tmp_path)).status == 413
    monkeypatch.setattr(attachment_transfer, 'UPLOAD_SECONDS', 0.05)
    monkeypatch.setattr(attachment_transfer, 'IDLE', 5)
    assert refused([PDF[:100]], len(PDF), str(tmp_path), pause=5).code == 'upload_timeout'
    assert refused([PDF], len(PDF), '/nowhere').code == 'attachment_store_unavailable'
    assert list(tmp_path.iterdir()) == []


# Downloading ---------------------------------------------------------------------

def downloaded(store, row, *, stop_after=None, stall=False, disconnect=False, checksum=False, report=None, service=None):
    """Drive the ASGI response by hand: (messages, slots in use afterwards)."""
    messages, service = [], service or Attachments(store)

    async def scenario():
        async def receive_():
            if not disconnect: await asyncio.sleep(60)
            return {'type': 'http.disconnect'}

        async def send(message):
            if stall and messages: await asyncio.sleep(60)
            messages.append(message)
        await Download(service, 'owner', row, checksum=checksum, report=report)({'type': 'http'}, receive_, send)
    try:
        run(scenario())
    finally:
        assert not service.downloads.users
    return messages


def row_of(data, **changes):
    return SimpleNamespace(**{'id': uuid4(), 'size': len(data), 'sha256': sha(data), 'file_name': '논문 "1"\r\n.pdf', **changes})


def complete(messages):
    return bool(messages) and messages[-1]['type'] == 'http.response.body' and not messages[-1]['more_body']


def test_download_sends_only_fixed_headers_and_the_exact_bytes():
    with running() as (bucket, endpoint):
        row = row_of(PDF)
        bucket.objects[str(row.id)] = PDF
        messages = downloaded(storage(endpoint), row, checksum=True)
    headers = dict(messages[0]['headers'])
    assert messages[0]['status'] == 200 and complete(messages) and b''.join(m['body'] for m in messages[1:]) == PDF
    assert len(messages) > 3  # streamed in chunks
    assert headers == {
        b'content-type': b'application/pdf', b'content-length': str(len(PDF)).encode(), b'cache-control': b'no-store',
        b'content-disposition': b"attachment; filename=\"attachment.pdf\"; filename*=UTF-8''%EB%85%BC%EB%AC%B8%20%221%22%0D%0A.pdf",
        b'x-content-type-options': b'nosniff', b'cross-origin-resource-policy': b'same-origin',
        b'content-security-policy': b"default-src 'none'; sandbox; frame-ancestors 'none'", b'x-attachment-sha256': sha(PDF).encode()}


@pytest.mark.parametrize('fault', ['swap', 'short'])
def test_a_damaged_object_never_completes(fault):
    with running() as (bucket, endpoint):
        row = row_of(PDF)
        bucket.objects[str(row.id)] = PDF
        bucket.faults['GET'] = [fault]
        messages = downloaded(storage(endpoint), row)
    assert messages[0]['status'] == 200 and not complete(messages) and b''.join(m['body'] for m in messages[1:]) != PDF


@pytest.mark.parametrize('damage', ['missing', 'length', 'error'])
def test_a_store_problem_before_the_first_byte_is_503(damage):
    with running() as (bucket, endpoint):
        row = row_of(PDF)
        if damage != 'missing': bucket.objects[str(row.id)] = PDF + (b'x' if damage == 'length' else b'')
        if damage == 'error': bucket.faults['GET'] = ['error']
        with pytest.raises(ResearchError) as caught: downloaded(storage(endpoint), row)
    assert (caught.value.code, caught.value.status) == ('attachment_store_unavailable', 503)


def test_a_client_that_stops_or_leaves_gives_its_slot_back(monkeypatch, tmp_path):
    monkeypatch.setattr(attachment_transfer, 'IDLE', 0.05)
    row = row_of(PDF)
    (tmp_path / str(row.id)).write_bytes(PDF)
    assert not complete(downloaded(DirectoryStorage(tmp_path), row, stall=True))
    assert not complete(downloaded(DirectoryStorage(tmp_path), row, disconnect=True))


def test_a_download_reports_its_end_once(monkeypatch, tmp_path):
    monkeypatch.setattr(attachment_transfer, 'IDLE', 0.05)
    monkeypatch.setattr(attachment_transfer, 'WAIT', 0)
    codes, row, small = [], row_of(PDF), row_of(PDF[:10])

    async def report(code): codes.append(code)
    for one, data in ((row, PDF), (small, PDF[:10])): (tmp_path / str(one.id)).write_bytes(data)
    store = DirectoryStorage(tmp_path)
    assert complete(downloaded(store, row, report=report)) and complete(downloaded(store, small, report=report))
    downloaded(store, row, disconnect=True, report=report)
    downloaded(store, small, disconnect=True, report=report)
    downloaded(store, row, stall=True, report=report)
    assert codes == [None, None, 'client_disconnected', 'client_disconnected', 'transfer_timeout']
    codes.clear()
    (tmp_path / str(row.id)).write_bytes(bytes(len(PDF)))
    downloaded(store, row, report=report)
    (tmp_path / str(row.id)).unlink()
    with pytest.raises(ResearchError): downloaded(store, row, report=report)

    async def cancelled():
        async def wait(message=None): await asyncio.sleep(60)
        task = asyncio.create_task(Download(Attachments(store), 'owner', small, report=report)({'type': 'http'}, wait, wait))
        await asyncio.sleep(0.02)
        task.cancel()
        with pytest.raises(asyncio.CancelledError): await task
    monkeypatch.setattr(attachment_transfer, 'IDLE', 5)
    run(cancelled())
    full = Attachments(store)
    full.downloads.total = 0
    with pytest.raises(ResearchError): downloaded(store, small, report=report, service=full)
    assert codes == ['attachment_store_unavailable', 'attachment_store_unavailable', 'transfer_interrupted', 'attachment_busy']


# Operator tools ------------------------------------------------------------------

def test_inventory_reports_each_difference_once():
    from ops.attachment_inventory import compare
    before = {'ok': ('stored', 3, False), 'gone': ('stored', 3, False), 'short': ('stored', 3, False), 'due': ('deleting', 5, True),
              'finished': ('stored', 1, False)}
    after = {**before, 'new': ('stored', 9, False), 'running': ('reserved', 2, False)}
    after.pop('finished')
    found = {'ok': 3, 'short': 2, 'due': 5, 'stray': 7, 'finished': 1}
    result = compare(before, found, after, {'ok': 'h', 'lost': 'h'})
    assert result['missing'] == ['gone'] and result['sizeMismatch'] == ['short'] and result['unknown'] == {'stray': 7}
    assert result['withoutLedger'] == ['lost'] and result['cleanupDue'] == ['due']
    assert result['counts'] == {'objects': 5, 'ledger': 6, 'live': 2, 'uploading': 1} and result['bytes'] == {'ledger': 25, 'objects': 18}


def test_store_check_passes_and_names_the_failing_step():
    from ops.attachment_store_check import check
    with running() as (bucket, endpoint):
        said = []
        assert run(check(storage(endpoint), said.append)) and said == ['put: ok', 'size: ok', 'get: ok', 'list: ok', 'delete: ok']
        assert bucket.objects == {}
        bucket.faults['GET'] = ['refuse']; said.clear()
        assert not run(check(storage(endpoint), said.append)) and said[-1].startswith('get: FAILED (status 403); object ')
