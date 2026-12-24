"""Attachment bytes between clients, the spool and the object store (#106).

Runs on the event loop and holds no database connection: the API has five of them for everything. The slots are
process-wide and shared by the web screens and all access tokens of a user.
"""
import asyncio
from collections import Counter
from contextlib import asynccontextmanager
import hashlib
import logging
import tempfile
import time

from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect
from starlette.responses import Response

from .attachment_files import LIMIT, MIME, check_pdf, disposition, refuse, too_large
from .attachment_store import StoreUnavailable
from .research import fail

log = logging.getLogger('hosting')
WAIT, BUSY_SECONDS = 5, 10
IDLE, UPLOAD_SECONDS, DOWNLOAD_SECONDS = 15, 300, 600


def busy():
    fail('attachment_busy', 'Too many attachment transfers; try again shortly', 429, {'retryAfterSeconds': BUSY_SECONDS})


def unavailable():
    fail('attachment_store_unavailable', 'Attachment storage is unavailable; try again', 503)


class Slots:
    """At most `total` transfers, `each` per user. Counters only change on the event loop, between awaits."""
    def __init__(self, total, each):
        self.total, self.each, self.users = total, each, Counter()

    @asynccontextmanager
    async def hold(self, owner):
        deadline = time.monotonic() + WAIT
        while self.users.total() >= self.total or self.users[owner] >= self.each:
            if time.monotonic() >= deadline:
                busy()
            await asyncio.sleep(0.1)
        self.users[owner] += 1
        try:
            yield
        finally:
            self.users[owner] -= 1
            self.users += Counter()  # Forget users without a transfer.


class Spool:
    """The received file on disk. It has no name after creation, so nothing is left behind by a crash."""
    def __init__(self, directory):
        self.stream = tempfile.TemporaryFile(dir=directory)
        self.size, self.hash = 0, hashlib.sha256()

    def add(self, chunk):
        self.stream.write(chunk)
        self.hash.update(chunk)
        self.size += len(chunk)


async def receive(request, declared, directory):
    """The whole request body as a checked Spool; the caller closes its stream."""
    try:
        spool = await run_in_threadpool(Spool, directory)
    except OSError:
        log.warning('Attachment spool is unavailable')
        unavailable()
    try:
        body = request.stream()
        async with asyncio.timeout(UPLOAD_SECONDS):
            while True:
                async with asyncio.timeout(IDLE):
                    chunk = await anext(body, None)
                if chunk is None:
                    break
                if spool.size + len(chunk) > LIMIT:
                    too_large()
                if chunk:
                    await run_in_threadpool(spool.add, chunk)
        if spool.size != declared:
            refuse('contentLength', 'The body does not match Content-Length')
        await run_in_threadpool(check_pdf, spool.stream, spool.size)
        return spool
    except (TimeoutError, ClientDisconnect):
        spool.stream.close()
        fail('upload_timeout', 'The upload stopped before it was complete', 408)
    except OSError:
        spool.stream.close()
        log.warning('Attachment spool is unavailable')
        unavailable()
    except BaseException:
        spool.stream.close()
        raise


class Download(Response):
    """Forwards the stored object under fixed headers.

    Length and SHA-256 come from the database. The last chunk is held back until the hash matches, so a damaged or
    replaced object never completes. After the headers are out the only way to report a failure is to stop: returning
    without the final message makes the server cut the connection.
    """
    background, status_code = None, 200

    def __init__(self, service, owner, row, *, checksum=False):  # Response.__init__ would render a body in memory.
        self.service, self.owner = service, owner
        self.identity, self.size, self.sha256 = row.id, row.size, row.sha256
        self.fields = {
            'Content-Type': MIME, 'Content-Length': str(row.size), 'Content-Disposition': disposition(row.file_name),
            'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
            'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
            **({'X-Attachment-SHA256': row.sha256} if checksum else {})}

    async def __call__(self, scope, receive, send):
        async with self.service.downloads.hold(self.owner):
            started = False
            try:
                async with asyncio.timeout(DOWNLOAD_SECONDS), self.service.store.open(self.identity) as (length, chunks):
                    if length is not None and length != self.size:
                        raise StoreUnavailable('length')
                    started = True
                    await self.message(send, {'type': 'http.response.start', 'status': 200, 'headers': [
                        (name.lower().encode(), value.encode('latin-1')) for name, value in self.fields.items()]})
                    await self.forward(chunks, receive, send)
            except (StoreUnavailable, TimeoutError):
                log.warning('Attachment download failed')
                if not started:
                    unavailable()

    @staticmethod
    async def message(send, value):
        async with asyncio.timeout(IDLE):  # A client that stopped reading gives its slot back.
            await send(value)

    async def forward(self, chunks, receive, send):
        gone = asyncio.create_task(self.disconnected(receive))
        try:
            total, digest, held = 0, hashlib.sha256(), b''
            async for chunk in chunks:
                if gone.done():
                    return
                total += len(chunk)
                if total > self.size:
                    raise StoreUnavailable('length')
                digest.update(chunk)
                if held:
                    await self.message(send, {'type': 'http.response.body', 'body': held, 'more_body': True})
                held = chunk
            if total != self.size or digest.hexdigest() != self.sha256:
                raise StoreUnavailable('content')
            await self.message(send, {'type': 'http.response.body', 'body': held, 'more_body': False})
        finally:
            gone.cancel()

    @staticmethod
    async def disconnected(receive):
        while (await receive())['type'] != 'http.disconnect':
            pass
