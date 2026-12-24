"""Object storage of attachment files (#106): Oracle Object Storage through its S3-compatible API.

Requests are signed with AWS Signature Version 4 and sent with httpx (already in the image) instead of an SDK: five
calls are needed and an SDK costs memory the API does not have. Files are streamed in both directions. Errors never
carry the key, the endpoint's answer or a URL. `ATTACHMENT_STORE=directory` is a local stand-in for tests only.
"""
import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import hmac
import os
from pathlib import Path
import re
from urllib.parse import quote, urlsplit
from uuid import UUID
import xml.etree.ElementTree as ElementTree

import httpx
from starlette.concurrency import run_in_threadpool

from .attachment_files import CHUNK, MIME
from .settings import secret

EMPTY = hashlib.sha256(b'').hexdigest()
PUT_SECONDS, CALL_SECONDS = 60, 20
TIMEOUT = httpx.Timeout(15, connect=3)
PAGE_LIMIT_BYTES = 4 * 1024 * 1024
TOTAL_BYTES, TEXT_TOTAL_BYTES = 10_000_000_000, 1024 ** 3


class StoreUnavailable(Exception):
    """The result of the call is not known: the object may or may not be there."""


class StoreRefused(StoreUnavailable):
    """The store answered, or was never reached: this call changed nothing."""


class ObjectMissing(StoreUnavailable):
    pass


def digest(key, value):
    return hmac.new(key, value.encode(), hashlib.sha256).digest()


def sign(method, host, path, query, headers, payload_hash, *, region, access_key, secret_key, at):
    """Signature Version 4 for one request; returns every header to send except Host. `path` is already encoded."""
    stamp = at.strftime('%Y%m%dT%H%M%SZ')
    scope = stamp[:8] + '/' + region + '/s3/aws4_request'
    sent = {**headers, 'x-amz-content-sha256': payload_hash, 'x-amz-date': stamp}
    signed = {name.lower(): ' '.join(value.split()) for name, value in {**sent, 'host': host}.items()}
    names = ';'.join(sorted(signed))
    arguments = '&'.join(quote(name, safe='-_.~') + '=' + quote(value, safe='-_.~') for name, value in sorted(query.items()))
    canonical = '\n'.join([method, path, arguments, *(name + ':' + signed[name] for name in sorted(signed)), '', names, payload_hash])
    text = '\n'.join(['AWS4-HMAC-SHA256', stamp, scope, hashlib.sha256(canonical.encode()).hexdigest()])
    key = ('AWS4' + secret_key).encode()
    for part in (stamp[:8], region, 's3', 'aws4_request'):
        key = digest(key, part)
    signature = hmac.new(key, text.encode(), hashlib.sha256).hexdigest()
    return {**sent, 'Authorization': 'AWS4-HMAC-SHA256 Credential=' + access_key + '/' + scope
            + ',SignedHeaders=' + names + ',Signature=' + signature}


async def chunks_of(stream):
    """The spooled file from its start, read off the event loop."""
    await run_in_threadpool(stream.seek, 0)
    while chunk := await run_in_threadpool(stream.read, CHUNK):
        yield chunk


@dataclass(frozen=True)
class ObjectStorage:
    endpoint: str
    region: str
    bucket: str
    access_key: str = field(repr=False)
    secret_key: str = field(repr=False)
    tls: object = field(default=True, repr=False, compare=False)

    def request(self, method, name='', query=None, headers=None, payload_hash=EMPTY):
        parts = urlsplit(self.endpoint)
        path = '/' + quote(self.bucket, safe='-_.~') + ('/' + quote(name, safe='-_.~') if name else '')
        query = query or {}
        sent = sign(method, parts.netloc, path, query, headers or {}, payload_hash, region=self.region,
                    access_key=self.access_key, secret_key=self.secret_key, at=datetime.now(timezone.utc))
        arguments = '&'.join(quote(key, safe='-_.~') + '=' + quote(value, safe='-_.~') for key, value in sorted(query.items()))
        return self.endpoint + path + ('?' + arguments if arguments else ''), {**sent, 'Accept-Encoding': 'identity'}

    @asynccontextmanager
    async def call(self, method, name='', *, query=None, headers=None, payload_hash=EMPTY, content=None):
        url, sent = self.request(method, name, query, headers, payload_hash)
        try:
            async with httpx.AsyncClient(verify=self.tls, timeout=TIMEOUT, follow_redirects=False, trust_env=False) as client:
                async with client.stream(method, url, headers=sent, content=content) as reply:
                    yield reply
        except (httpx.ConnectError, httpx.ConnectTimeout):
            raise StoreRefused('unreachable') from None
        except httpx.HTTPError:
            raise StoreUnavailable('interrupted') from None

    @staticmethod
    def check(reply, *accepted):
        if reply.status_code in accepted:
            return
        if reply.status_code == 404:
            raise ObjectMissing('missing')
        # 3xx and 4xx are definite answers; a 5xx may follow a write that did happen.
        raise (StoreRefused if 300 <= reply.status_code < 500 else StoreUnavailable)('status ' + str(reply.status_code))

    async def put(self, identity, stream, size, sha256):
        try:
            async with asyncio.timeout(PUT_SECONDS):
                async with self.call('PUT', str(identity), headers={'Content-Type': MIME, 'Content-Length': str(size)},
                                     payload_hash=sha256, content=chunks_of(stream)) as reply:
                    self.check(reply, 200, 201)
        except ObjectMissing:  # A PUT answered 404 means the bucket is not there.
            raise StoreRefused('bucket') from None
        except TimeoutError:
            raise StoreUnavailable('timeout') from None

    async def size(self, identity):
        """Stored length, or None when the object is not there."""
        try:
            async with asyncio.timeout(CALL_SECONDS):
                async with self.call('HEAD', str(identity)) as reply:
                    self.check(reply, 200)
                    return int(reply.headers.get('content-length', '-1'))
        except ObjectMissing:
            return None
        except (TimeoutError, ValueError):
            raise StoreUnavailable('timeout') from None

    @asynccontextmanager
    async def open(self, identity):
        """Yields (length or None, async iterator). Reading errors surface as StoreUnavailable from the iterator."""
        async with self.call('GET', str(identity)) as reply:
            self.check(reply, 200)
            length = reply.headers.get('content-length', '')
            yield int(length) if length.isdigit() else None, reply.aiter_raw(CHUNK)

    async def delete(self, identity):
        """Returns only when the object is certainly gone."""
        try:
            async with asyncio.timeout(CALL_SECONDS):
                async with self.call('DELETE', str(identity)) as reply:
                    self.check(reply, 200, 204)
        except ObjectMissing:
            # Oracle may also answer 404 when the key lost its rights. Only a listing that works proves the absence.
            if str(identity) in await self.listing(str(identity)):
                raise StoreUnavailable('delete') from None
        except TimeoutError:
            raise StoreUnavailable('timeout') from None

    async def listing(self, prefix=''):
        """Every object as {name: size}, through ListObjects v1 (the version Oracle documents)."""
        try:
            return await self.pages(prefix)
        except ObjectMissing:  # A listing answered 404 means the bucket is not there, or not visible to this key.
            raise StoreRefused('bucket') from None
        except (TimeoutError, ElementTree.ParseError, KeyError, ValueError):
            raise StoreUnavailable('listing') from None

    async def pages(self, prefix):
        found, marker = {}, ''
        while True:
            async with asyncio.timeout(CALL_SECONDS):
                async with self.call('GET', query={
                        'max-keys': '1000', **({'prefix': prefix} if prefix else {}), **({'marker': marker} if marker else {})}) as reply:
                    self.check(reply, 200)
                    body = bytearray()
                    async for chunk in reply.aiter_raw(CHUNK):
                        body += chunk
                        if len(body) > PAGE_LIMIT_BYTES:
                            raise StoreUnavailable('listing')
            if b'<!DOCTYPE' in body or b'<!ENTITY' in body:
                raise StoreUnavailable('listing')
            page, truncated = [], False
            for element in ElementTree.fromstring(bytes(body)):
                tag = element.tag.rsplit('}', 1)[-1]
                if tag == 'IsTruncated':
                    truncated = element.text == 'true'
                if tag == 'Contents':
                    values = {child.tag.rsplit('}', 1)[-1]: child.text or '' for child in element}
                    page.append((values['Key'], int(values['Size'])))
            found.update(page)
            if not truncated:
                return found
            if not page or page[-1][0] <= marker:
                raise StoreUnavailable('listing')
            marker = page[-1][0]


@dataclass(frozen=True)
class DirectoryStorage:
    """APP_ENV=test only: one private file per object. An existing object is never replaced."""
    root: Path

    def path(self, identity):
        return self.root / str(identity if isinstance(identity, UUID) else UUID(identity))

    async def put(self, identity, stream, size, sha256):
        def write():
            target, partial = self.path(identity), self.root / ('.' + str(identity))
            stream.seek(0)
            try:
                with open(partial, 'wb') as output:
                    while chunk := stream.read(CHUNK):
                        output.write(chunk)
                os.link(partial, target)
            except OSError:
                raise StoreRefused('directory') from None
            finally:
                partial.unlink(missing_ok=True)
        await run_in_threadpool(write)

    async def size(self, identity):
        try:
            return self.path(identity).stat().st_size
        except FileNotFoundError:
            return None

    @asynccontextmanager
    async def open(self, identity):
        try:
            stream = open(self.path(identity), 'rb')
        except FileNotFoundError:
            raise ObjectMissing('missing') from None
        with stream:
            yield os.fstat(stream.fileno()).st_size, chunks_of(stream)

    async def delete(self, identity):
        self.path(identity).unlink(missing_ok=True)

    async def listing(self):
        return {path.name: path.stat().st_size for path in self.root.iterdir() if not path.name.startswith('.')}


STORE_SETTINGS = ('ATTACHMENT_ENDPOINT', 'ATTACHMENT_REGION', 'ATTACHMENT_BUCKET', 'ATTACHMENT_ACCESS_KEY', 'ATTACHMENT_SECRET_KEY')


def endpoint(value):
    parts = urlsplit(value)
    testing = os.getenv('APP_ENV') == 'test' and parts.scheme == 'http' and parts.hostname == '127.0.0.1'
    if ((parts.scheme != 'https' and not testing) or not parts.hostname or parts.path or parts.query or parts.fragment
            or parts.username or parts.password or value != parts.scheme + '://' + parts.netloc):
        raise ValueError('ATTACHMENT_ENDPOINT must be an https origin without a path')
    return value


def configured_store():
    """None when nothing is configured (attachments are off). Anything partial or invalid stops the start."""
    kind = os.getenv('ATTACHMENT_STORE', '')
    # os.getenv first: a *_FILE that cannot be read must stop the start, not switch the feature off.
    given = [name for name in STORE_SETTINGS if os.getenv(name) or os.getenv(name + '_FILE')]
    if not kind:
        if given:
            raise ValueError('ATTACHMENT_STORE is required with other attachment store settings')
        return None
    if kind == 'directory':
        root = Path(os.getenv('ATTACHMENT_DIRECTORY', ''))
        if os.getenv('APP_ENV') != 'test' or given or not root.is_absolute() or not root.is_dir():
            raise ValueError('The directory attachment store is for tests and needs ATTACHMENT_DIRECTORY')
        return DirectoryStorage(root)
    if kind != 'oci':
        raise ValueError('ATTACHMENT_STORE must be oci')
    values = {name: secret(name) for name in STORE_SETTINGS}
    if (not all(values.values()) or not re.fullmatch(r'[a-z0-9-]{1,40}', values['ATTACHMENT_REGION'])
            or not re.fullmatch(r'[A-Za-z0-9._-]{1,256}', values['ATTACHMENT_BUCKET'])
            or not re.fullmatch(r'[\x21-\x7e]{1,256}', values['ATTACHMENT_ACCESS_KEY'])
            or not re.fullmatch(r'[\x21-\x7e]{1,256}', values['ATTACHMENT_SECRET_KEY'])):
        raise ValueError('Attachment store settings are incomplete or invalid')
    return ObjectStorage(endpoint(values['ATTACHMENT_ENDPOINT']), values['ATTACHMENT_REGION'], values['ATTACHMENT_BUCKET'],
                         values['ATTACHMENT_ACCESS_KEY'], values['ATTACHMENT_SECRET_KEY'], httpx.create_ssl_context(trust_env=False))


def byte_limit(name, default):
    value = os.getenv(name) or str(default)
    if not re.fullmatch(r'[1-9]\d{0,14}', value):
        raise ValueError(name + ' must be a positive number of bytes')
    return int(value)
