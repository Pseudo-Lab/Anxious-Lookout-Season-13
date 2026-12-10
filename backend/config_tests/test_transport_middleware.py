"""#90: the API `auth_transport` middleware, pinned before and after its move from BaseHTTPMiddleware to plain
ASGI (the runner `authenticate` half went with the runner, #124). No DB (the probe routes never touch it), no network.

The probe routes are added by the tests themselves; the middleware wraps every route, so they exercise exactly the
code a real route sees. Each case asserts status, body and the Cache-Control header.
"""

import pytest
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.testclient import TestClient

from app.main import SESSION_COOKIE, create_app as create_api
from app.settings import Settings

ORIGIN = 'https://m2.example.invalid'
KEY = 'A' * 43 + '='  # A syntactically valid Fernet key; nothing is encrypted in these tests.


def settings(**changes):
    value = dict(database_url='postgresql+psycopg://unused:unused@127.0.0.1:1/unused', origin=ORIGIN,
                 oauth_mode='github', client_id='unused', client_secret='unused', transaction_key=KEY,
                 authorize_url='https://github.invalid/authorize', token_url='https://github.invalid/token',
                 user_url='https://github.invalid/user', trusted_proxy_cidrs=('10.42.0.0/16',))
    value.update(changes)
    return Settings(**value)


def probe_api(config):
    app = create_api(config)
    prefix = config.base_path + '/api'

    def chunks():
        yield b'data: one\n\n'
        yield b'data: two\n\n'

    @app.get(prefix + '/research/probe')
    def research_probe():
        return {'ok': True}

    @app.get(prefix + '/research/probe-cached')
    def research_probe_cached():
        return JSONResponse({'ok': True}, headers={'Cache-Control': 'private, max-age=60'})

    @app.get(prefix + '/research/probe-stream')
    def research_probe_stream():
        return StreamingResponse(chunks(), media_type='text/event-stream')

    # Under the cacheable /api/public/posts/ prefix, but not shadowed by the real /posts or /posts/{slug} routes.
    @app.get(prefix + '/public/posts/probe/own')
    def public_posts_probe():
        return JSONResponse({'items': []}, headers={'Cache-Control': 'public, max-age=30'})

    @app.get(prefix + '/public/posts/probe/none')
    def public_posts_plain_probe():
        return JSONResponse({'items': []})

    @app.get(prefix + '/public/posts/probe/not-modified')
    def public_posts_not_modified_probe():
        return Response(status_code=304, headers={'Cache-Control': 'public, max-age=30'})

    @app.get(prefix + '/public/posts/probe/missing')
    def public_posts_missing_probe():
        return JSONResponse({'error': 'x'}, status_code=404, headers={'Cache-Control': 'public, max-age=30'})

    @app.post(prefix + '/public/posts/probe/own')
    def public_posts_write_probe():
        return JSONResponse({'ok': True}, headers={'Cache-Control': 'public, max-age=30'})

    @app.get(prefix + '/other/probe')
    def other_probe():
        return JSONResponse({'ok': True}, headers={'Cache-Control': 'public, max-age=30'})

    return app


@pytest.fixture
def api(monkeypatch):
    for name in ('CODEX_USER_RUNNERS_ENABLE', 'CODEX_RUNNERS_FILE', 'CODEX_PERSONAL_ACCOUNT_ID'):
        monkeypatch.delenv(name, raising=False)
    return probe_api(settings())


def client_for(app, peer='203.0.113.9'):
    return TestClient(app, base_url=ORIGIN, client=(peer, 50000), raise_server_exceptions=False)


def test_matching_origin_passes_and_is_never_cached(api):
    reply = client_for(api).get('/api/research/probe')
    assert (reply.status_code, reply.json(), reply.headers['cache-control']) == (200, {'ok': True}, 'no-store')
    # A route's own Cache-Control is replaced (one header, not appended).
    reply = client_for(api).get('/api/research/probe-cached')
    assert reply.status_code == 200 and reply.headers.get_list('cache-control') == ['no-store']


@pytest.mark.parametrize('base', ['http://m2.example.invalid', 'https://other.example.invalid',
                                  'https://m2.example.invalid:8443'])
def test_wrong_scheme_host_or_port_is_not_ready(api, base):
    reply = TestClient(api, base_url=base, client=('203.0.113.9', 50000)).get('/api/research/probe')
    assert reply.status_code == 503
    assert reply.json() == {'error': {'code': 'not_ready', 'message': 'Service is not ready'}}
    assert reply.headers['cache-control'] == 'no-store'


def test_github_start_mismatch_redirects_to_login_failure(api):
    reply = TestClient(api, base_url='http://m2.example.invalid', client=('203.0.113.9', 50000),
                       follow_redirects=False).get('/api/auth/github/start')
    assert reply.status_code == 303
    assert reply.headers['location'] == '/auth/login/?auth_error=server_error'
    assert reply.headers['cache-control'] == 'no-store' and reply.headers['referrer-policy'] == 'no-referrer'


def test_forwarded_proto_only_from_trusted_peer(api):
    # Plain HTTP to the app, HTTPS at the proxy: only a trusted peer's X-Forwarded-Proto counts.
    headers = {'x-forwarded-proto': 'https'}
    trusted = TestClient(api, base_url='http://m2.example.invalid', client=('10.42.0.7', 50000))
    assert trusted.get('/api/research/probe', headers=headers).status_code == 200
    untrusted = TestClient(api, base_url='http://m2.example.invalid', client=('203.0.113.9', 50000))
    assert untrusted.get('/api/research/probe', headers=headers).status_code == 503
    # A trusted peer without the header has no protocol at all.
    assert trusted.get('/api/research/probe').status_code == 503


def test_non_auth_paths_are_not_origin_checked(api):
    reply = TestClient(api, base_url='http://wrong.invalid', client=('203.0.113.9', 50000)).get('/api/other/probe')
    assert reply.status_code == 200 and reply.headers.get_list('cache-control') == ['no-store']


def test_mock_oauth_skips_check_and_cookie_triggers_it(monkeypatch):
    for name in ('CODEX_USER_RUNNERS_ENABLE', 'CODEX_RUNNERS_FILE', 'CODEX_PERSONAL_ACCOUNT_ID'):
        monkeypatch.delenv(name, raising=False)
    wrong = dict(base_url='http://wrong.invalid', client=('203.0.113.9', 50000))
    mock = probe_api(settings(oauth_mode='mock'))
    assert TestClient(mock, cookies={SESSION_COOKIE: 'x'}, **wrong).get('/api/research/probe').status_code == 200
    disabled = probe_api(settings(oauth_mode='disabled'))
    assert TestClient(disabled, **wrong).get('/api/research/probe').status_code == 200
    assert TestClient(disabled, cookies={SESSION_COOKIE: 'x'}, **wrong).get('/api/research/probe').status_code == 503


def test_public_cacheable_get_keeps_its_own_cache_header(api):
    client = client_for(api)
    assert client.get('/api/public/posts/probe/own').headers.get_list('cache-control') == ['public, max-age=30']
    reply = client.get('/api/public/posts/probe/not-modified')
    assert reply.status_code == 304 and reply.headers.get_list('cache-control') == ['public, max-age=30']
    # No header of its own: the middleware supplies no-store (setdefault).
    assert client.get('/api/public/posts/probe/none').headers.get_list('cache-control') == ['no-store']
    # Cacheable path but not 200/304, or not GET: always no-store.
    reply = client.get('/api/public/posts/probe/missing')
    assert reply.status_code == 404 and reply.headers.get_list('cache-control') == ['no-store']
    assert client.post('/api/public/posts/probe/own').headers.get_list('cache-control') == ['no-store']


def test_not_found_and_errors_are_no_store(api):
    reply = client_for(api).get('/api/research/missing')
    assert reply.status_code == 404 and reply.headers['cache-control'] == 'no-store'


def test_stream_passes_through_with_no_store(api):
    with client_for(api).stream('GET', '/api/research/probe-stream') as reply:
        assert reply.status_code == 200
        assert reply.headers['content-type'].startswith('text/event-stream')
        assert reply.headers['cache-control'] == 'no-store'
        assert b''.join(reply.iter_bytes()) == b'data: one\n\ndata: two\n\n'



def test_no_base_http_middleware_remains(api):
    """#90: the check runs as plain ASGI middleware; nothing buffers or re-wraps a streaming response."""
    from starlette.middleware.base import BaseHTTPMiddleware
    classes = [entry.cls for entry in api.user_middleware]
    assert classes and all(not issubclass(cls, BaseHTTPMiddleware) for cls in classes)
