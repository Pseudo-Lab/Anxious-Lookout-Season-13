"""API listener gate (#62, #124): one public listener; the /api/internal prefix never reaches the app.
Unit level and over a real loopback socket (no DB)."""
import errno
import http.client
import json
import socket
import threading
import time

import pytest
import uvicorn

from app import serve

CALLBACK = '/api/internal/research/tools'


async def echo(scope, receive, send):
    if scope['type'] == 'lifespan':
        while True:
            message = await receive()
            if message['type'] == 'lifespan.startup':
                await send({'type': 'lifespan.startup.complete'})
            elif message['type'] == 'lifespan.shutdown':
                await send({'type': 'lifespan.shutdown.complete'})
                return
    body = json.dumps({'path': scope['path'], 'port': scope['server'][1]}).encode()
    await send({'type': 'http.response.start', 'status': 200, 'headers': [(b'content-type', b'application/json')]})
    await send({'type': 'http.response.body', 'body': body})


@pytest.mark.parametrize('path,expected', [
    (CALLBACK, False),
    ('/api/internal', False),
    ('/api/internal/', False),
    ('/api/internal/anything', False),
    ('/api/internalx', False),
    ('/api/internal\x00/research/tools', False),
    ('/api/interna', True),
    ('/api/INTERNAL/research/tools', True),  # no such route; the app answers 404
    ('/api/research/agent/v1/research_list', True),
    ('/healthz', True),
    ('/readyz', True)])
def test_gate_table(path, expected):
    assert serve.allowed(path, '') is expected


def test_base_path_is_part_of_the_internal_prefix():
    assert not serve.allowed('/base' + CALLBACK, '/base')
    assert serve.allowed(CALLBACK, '/base')  # not the base path's internal prefix
    assert serve.allowed('/base/api/research/posts', '/base')


def test_no_internal_listener_or_flag_remains():
    assert not hasattr(serve, 'INTERNAL_PORT') and not hasattr(serve, 'FLAG')
    assert not hasattr(serve, 'stream_aware_h11')


@pytest.fixture(scope='module')
def listener():
    server = uvicorn.Server(uvicorn.Config(serve.gate(echo, ''), access_log=False, proxy_headers=False,
                                           log_level='warning', http='h11'))
    sockets = [serve.listener(serve.PUBLIC_PORT)]
    thread = threading.Thread(target=server.run, kwargs={'sockets': sockets}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        assert time.monotonic() < deadline and thread.is_alive()
        time.sleep(0.05)
    yield
    server.should_exit = True
    thread.join(10)
    for sock in sockets:
        sock.close()


def call(port, path, method='POST', headers=None):
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=5)
    connection.request(method, path, body=b'{}', headers=headers or {})
    response = connection.getresponse()
    body = response.read()
    connection.close()
    return response.status, response.getheader('cache-control'), body


# Raw forms Traefik forwards undecoded; uvicorn decodes them into paths under the internal prefix.
ENCODED = ('/api/%69nternal/research/tools', '/api/internal%2Fresearch/tools', '/api/internal%2fresearch%2ftools',
           '/api%2Finternal%2Fresearch%2Ftools', '/api/internal%5Cresearch/tools', '/api/internal%00/research/tools',
           '/api/internal%252Fresearch/tools', '/api/internal;x/research/tools')


def test_public_socket_refuses_the_internal_prefix_with_or_without_proxy_headers(listener):
    status, _, body = call(8080, '/api/research/agent/v1/research_list')
    assert status == 200 and json.loads(body) == {'path': '/api/research/agent/v1/research_list', 'port': 8080}
    for headers in ({}, {'X-Forwarded-For': '10.42.0.5', 'X-Real-Ip': '10.42.0.5'}):
        for path in (CALLBACK, '/api/internal', '/api/internal/', '/api/internalx') + ENCODED:
            status, cache, body = call(8080, path, headers=headers)
            assert (status, cache) == (404, 'no-store'), path
            assert json.loads(body)['error']['code'] == 'not_found'


def test_nothing_listens_on_the_former_internal_port(listener):
    probe = socket.socket()
    probe.settimeout(2)
    try:
        assert probe.connect_ex(('127.0.0.1', 8081)) == errno.ECONNREFUSED
    finally:
        probe.close()
