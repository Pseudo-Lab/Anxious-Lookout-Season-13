"""A local S3-compatible bucket that checks every signature (#106). Used by config_tests and the DB suite.

It implements only what app.attachment_store sends, independently of app code: path-style PUT/HEAD/GET/DELETE and
ListObjects v1. `faults` makes the next calls of a method fail: 'drop' (does the work, never answers), 'refuse' (403),
'error' (500, does nothing), 'late' (answers 500 after storing), 'short' (GET stops half way), 'swap' (GET sends other
bytes of the same length), 'slow' (waits `delay` seconds first).
"""
from contextlib import contextmanager
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import threading
import time
from urllib.parse import parse_qsl, quote, urlsplit
from xml.sax.saxutils import escape

ACCESS, SECRET, REGION, BUCKET = 'fixture-access', 'fixture-secret/+=', 'ap-fixture-1', 'fixture-bucket'


class Bucket:
    def __init__(self):
        self.objects, self.faults, self.calls = {}, {}, []
        self.delay, self.page = 0.5, 1000
        self.lock = threading.Lock()

    def fault(self, method):
        with self.lock:
            planned = self.faults.get(method)
            return planned.pop(0) if planned else None


def signature(handler, payload_hash):
    """The request's expected Authorization value, computed from what arrived on the wire."""
    given = handler.headers.get('Authorization', '')
    names = given.split('SignedHeaders=')[-1].split(',')[0]
    parts = urlsplit(handler.path)
    query = '&'.join(sorted(quote(k, safe='-_.~') + '=' + quote(v, safe='-_.~') for k, v in parse_qsl(parts.query, keep_blank_values=True)))
    lines = ''.join(name + ':' + ' '.join(handler.headers.get(name, '').split()) + '\n' for name in names.split(';'))
    request = '\n'.join([handler.command, parts.path, query, lines, names, payload_hash])
    stamp = handler.headers.get('x-amz-date', '')
    scope = '/'.join([stamp[:8], REGION, 's3', 'aws4_request'])
    key = ('AWS4' + SECRET).encode()
    for part in scope.split('/'):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    text = '\n'.join(['AWS4-HMAC-SHA256', stamp, scope, hashlib.sha256(request.encode()).hexdigest()])
    required = {'host', 'x-amz-date', 'x-amz-content-sha256'}
    if not required <= set(names.split(';')):
        return None
    return ('AWS4-HMAC-SHA256 Credential=' + ACCESS + '/' + scope + ',SignedHeaders=' + names + ',Signature='
            + hmac.new(key, text.encode(), hashlib.sha256).hexdigest())


def handler_for(bucket):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def log_message(self, *arguments):
            pass

        def answer(self, status, body=b'', length=None):
            self.send_response(status)
            self.send_header('Content-Length', str(len(body) if length is None else length))
            self.send_header('Set-Cookie', 'store=leak')  # Must never reach a client of the API.
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def hang_up(self):
            self.close_connection = True
            self.connection.close()

        def serve(self):
            body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
            digest = hashlib.sha256(body).hexdigest()
            name = urlsplit(self.path).path.removeprefix('/' + BUCKET).removeprefix('/')
            bucket.calls.append((self.command, name))
            if self.headers.get('Transfer-Encoding') or self.headers.get('x-amz-content-sha256') != digest:
                return self.answer(400)
            if self.headers.get('Authorization') != signature(self, digest):
                return self.answer(403)
            fault = bucket.fault(self.command)
            if fault == 'slow':
                time.sleep(bucket.delay)
            if fault in ('refuse', 'error'):
                return self.answer(403 if fault == 'refuse' else 500)
            getattr(self, 'on_' + self.command.lower())(name, body, fault)

        do_PUT = do_HEAD = do_GET = do_DELETE = serve

        def on_put(self, name, body, fault):
            if name in bucket.objects:  # The bucket user has no OBJECT_OVERWRITE.
                return self.answer(403)
            bucket.objects[name] = body
            if fault == 'drop':
                return self.hang_up()
            self.answer(500 if fault == 'late' else 200)

        def on_head(self, name, body, fault):
            found = bucket.objects.get(name)
            self.answer(404) if found is None else self.answer(200, length=len(found))

        def on_delete(self, name, body, fault):
            bucket.objects.pop(name, None)
            if fault == 'drop':
                return self.hang_up()
            self.answer(204)

        def on_get(self, name, body, fault):
            if not name:
                return self.listing(dict(parse_qsl(urlsplit(self.path).query)))
            found = bucket.objects.get(name)
            if found is None:
                return self.answer(404)
            if fault == 'swap':
                found = bytes(len(found))
            if fault == 'short':
                self.answer(200, found[:len(found) // 2], length=len(found))
                return self.hang_up()
            self.answer(200, found)

        def listing(self, query):
            names = sorted(name for name in bucket.objects if name > query.get('marker', '') and name.startswith(query.get('prefix', '')))
            page = names[:min(bucket.page, int(query.get('max-keys', 1000)))]
            rows = ''.join('<Contents><Key>' + escape(name) + '</Key><Size>' + str(len(bucket.objects[name])) + '</Size></Contents>'
                           for name in page)
            self.answer(200, ('<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><IsTruncated>'
                              + str(len(names) > len(page)).lower() + '</IsTruncated>' + rows + '</ListBucketResult>').encode())
    return Handler


@contextmanager
def running():
    """Yields (bucket, endpoint origin)."""
    bucket = Bucket()
    server = ThreadingHTTPServer(('127.0.0.1', 0), handler_for(bucket))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.05}, daemon=True)
    thread.start()
    try:
        yield bucket, 'http://127.0.0.1:' + str(server.server_port)
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def storage(endpoint, **changes):
    from app.attachment_store import ObjectStorage
    return ObjectStorage(**{'endpoint': endpoint, 'region': REGION, 'bucket': BUCKET, 'access_key': ACCESS,
                            'secret_key': SECRET, **changes})
