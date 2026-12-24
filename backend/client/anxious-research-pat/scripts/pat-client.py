#!/usr/bin/env python3 -I
"""External PAT client. Public HTTPS only; no token argv/env, proxy, redirect or retry."""
import argparse
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import ssl
import stat
import sys
import tempfile
from urllib.parse import quote, urlsplit
from uuid import UUID

TOKEN = re.compile(r'rpat1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}')
CREDENTIALS = re.compile(r'(?:rpat1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}|rturn1\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43})')
OPERATIONS = frozenset({'research_list', 'research_get', 'research_versions', 'research_version_get',
    'research_relations', 'research_material_save', 'research_material_update', 'research_document_save',
    'research_document_update', 'research_relation_save', 'research_relation_update', 'research_archive',
    'research_post_save', 'research_post_draft_get', 'research_lint',
    'research_commented_posts', 'research_post_comments', 'research_post_comment_reply', 'research_post_comment_resolve',
    'research_attachments', 'research_attachment_text_save', 'research_attachment_text'})
ATTACHMENTS = {'attachment-upload': {'material', 'file', 'mutation_id', 'name', 'source'},
               'attachment-download': {'attachment', 'output'}}
FILE_LIMIT, FILE_SECONDS, HEADER_LIMIT = 20 * 1024 * 1024, 180, 4096


def safe(value):
    if isinstance(value, str): return CREDENTIALS.sub('[REDACTED]', value)
    if isinstance(value, list): return [safe(item) for item in value]
    if isinstance(value, dict): return {safe(key): safe(item) for key, item in value.items()}
    return value


def unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result: raise ValueError()
        result[key] = value
    return result


def read_token(filename):
    path = Path(filename)
    if not path.is_absolute() or path.parent.resolve() != path.parent:
        raise ValueError()
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise ValueError()
        descriptor = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(descriptor) as source:
            info = os.fstat(source.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 1024):
                raise ValueError()
            token = source.read(1025).strip()
        if not TOKEN.fullmatch(token) or str(UUID(token.split('.')[1])) != token.split('.')[1]:
            raise ValueError()
        return token
    finally:
        os.close(directory)


def origin_host(origin):
    parsed = urlsplit(origin)
    host = parsed.hostname
    authority = '[' + host + ']' if host and ':' in host else host
    if (parsed.scheme != 'https' or not host or not host.isascii() or parsed.netloc != authority
            or parsed.port is not None or parsed.path or parsed.query or parsed.fragment
            or parsed.username or parsed.password or any(ord(c) <= 32 or c in '\\%' for c in origin)):
        raise ValueError()
    return host


def tls_context():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    # Compiled platform paths, never the SSL_CERT_FILE/DIR or KEYLOG environment.
    defaults = ssl.get_default_verify_paths()
    cafile, capath = defaults.openssl_cafile, defaults.openssl_capath
    cafile = cafile if cafile and os.path.isfile(cafile) else None
    capath = capath if capath and os.path.isdir(capath) else None
    if not (cafile or capath): raise ValueError()
    context.load_verify_locations(cafile=cafile, capath=capath)
    return context


def connect(origin, timeout=20):
    return http.client.HTTPSConnection(origin_host(origin), 443, timeout=timeout, context=tls_context())


def decoded(response):
    raw = response.read(8_000_001)
    if len(raw) > 8_000_000: raise ValueError()
    result = json.loads(raw, object_pairs_hook=unique)
    if not isinstance(result, dict): raise ValueError()
    return response.status, safe(result)


def exchange(origin, path, *, token=None, body=None):
    connection = connect(origin)
    headers = {'Accept': 'application/json'}
    if token: headers['Authorization'] = 'Bearer ' + token
    if body is not None: headers['Content-Type'] = 'application/json'
    try:
        connection.request('POST' if body is not None else 'GET', path,
                           # Compact UTF-8, so the request is never larger than the arguments that were read.
                           body=json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode() if body is not None else None,
                           headers=headers)
        return decoded(connection.getresponse())
    finally:
        connection.close()


def header(value):
    """Percent-encoded like encodeURIComponent; the service refuses a longer value."""
    result = quote(value, safe="!*'()")
    if len(result) > HEADER_LIMIT: raise ValueError()
    return result


def upload(origin, base, token, args):
    """Stream one PDF. The answer must carry the SHA-256 of the bytes read here."""
    name, source = args.name or Path(args.file).name, args.source or ''
    if safe([name, source]) != [name, source]: raise ValueError()
    headers = {'Accept': 'application/json', 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/pdf',
               'Idempotency-Key': str(UUID(args.mutation_id)), 'X-Attachment-Name': header(name)}
    if source: headers['X-Attachment-Source'] = header(source)
    descriptor = os.open(args.file, os.O_RDONLY | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= FILE_LIMIT: raise ValueError()
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
        stream.seek(0)
        headers['Content-Length'] = str(info.st_size)
        # The service stores the file before it answers, so allow more silence than for JSON.
        connection = connect(origin, 100)
        try:
            connection.request('POST', base + '/api/research/agent/v1/materials/' + str(UUID(args.material)) + '/attachments',
                               body=stream, headers=headers)
            status, result = decoded(connection.getresponse())
        finally:
            connection.close()
    if 200 <= status < 300 and result.get('sha256') != digest: raise ValueError()
    return status, result


def download(origin, base, token, args):
    """Stream to a private file beside the output; the output name appears only after the SHA-256 matched."""
    output, identity = Path(args.output), str(UUID(args.attachment))
    if os.path.lexists(output): raise ValueError()
    connection, partial = connect(origin, 60), None
    try:
        connection.request('GET', base + '/api/research/agent/v1/attachments/' + identity + '/file',
                           headers={'Accept': 'application/pdf, application/json', 'Authorization': 'Bearer ' + token})
        response = connection.getresponse()
        if response.status != 200: return decoded(response)
        expected, size, digest = response.getheader('X-Attachment-SHA256'), 0, hashlib.sha256()
        descriptor, partial = tempfile.mkstemp(prefix='.attachment-', dir=output.parent)
        with os.fdopen(descriptor, 'wb') as stream:
            while chunk := response.read(65536):
                size += len(chunk)
                if size > FILE_LIMIT: raise ValueError()
                digest.update(chunk)
                stream.write(chunk)
        if not expected or digest.hexdigest() != expected: raise ValueError()
        os.close(os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))  # Never replaces another file.
        os.replace(partial, output)
        partial = None
        return 200, {'id': identity, 'output': str(output), 'size': size, 'sha256': expected}
    finally:
        connection.close()
        if partial is not None: os.unlink(partial)


def expired(*args): raise TimeoutError()


class Parser(argparse.ArgumentParser):
    def error(self, message):
        # Unknown options may accidentally contain a pasted secret. Do not let
        # argparse echo argv or its diagnostic into an agent transcript.
        raise ValueError()


def main(argv=None):
    parser = Parser(description=__doc__)
    parser.add_argument('--origin', required=True)
    parser.add_argument('--base-path', default='')
    parser.add_argument('--credential-file')
    parser.add_argument('operation')
    parser.add_argument('schema_operation', nargs='?')
    parser.add_argument('--path')
    for name in sorted(set().union(*ATTACHMENTS.values())):
        parser.add_argument('--' + name.replace('_', '-'))
    previous = signal.signal(signal.SIGALRM, expired)
    signal.setitimer(signal.ITIMER_REAL, 60)
    try:
        args = parser.parse_args(argv)
        origin_host(args.origin)
        if re.fullmatch(r'(?:/[A-Za-z0-9_-]+)*', args.base_path) is None: raise ValueError()
        allowed = ATTACHMENTS.get(args.operation, set())
        given = {name for name in set().union(*ATTACHMENTS.values()) if getattr(args, name) is not None}
        if not given <= allowed or not allowed - {'name', 'source'} <= given: raise ValueError()
        if args.operation == 'schema':
            if args.path or (args.schema_operation is not None and args.schema_operation not in OPERATIONS): raise ValueError()
            status, result = exchange(args.origin, args.base_path + '/api/research/client/operations.json')
            if 200 <= status < 300 and args.schema_operation: result = result[args.schema_operation]
        elif args.operation == 'public':
            if args.schema_operation or not args.path or not re.fullmatch(r'/api/public/(?:documents|releases|posts|post-tags)(?:/[A-Za-z0-9_-]+)*', args.path): raise ValueError()
            status, result = exchange(args.origin, args.base_path + args.path,
                token=read_token(args.credential_file) if args.credential_file else None)
        elif args.operation in ATTACHMENTS:
            if args.schema_operation or args.path or not args.credential_file: raise ValueError()
            signal.setitimer(signal.ITIMER_REAL, FILE_SECONDS)
            status, result = (upload if args.operation == 'attachment-upload' else download)(
                args.origin, args.base_path, read_token(args.credential_file), args)
        else:
            if args.operation not in OPERATIONS or args.schema_operation or args.path or not args.credential_file: raise ValueError()
            data = sys.stdin.buffer.read(1_000_001)
            if len(data) > 1_000_000: raise ValueError()
            body = json.loads(data, object_pairs_hook=unique)
            if not isinstance(body, dict) or safe(body) != body: raise ValueError()
            status, result = exchange(args.origin, args.base_path + '/api/research/agent/v1/' + args.operation,
                                      token=read_token(args.credential_file), body=body)
        print(json.dumps(result, ensure_ascii=True))
        return 0 if 200 <= status < 300 else 1
    except Exception:
        print(json.dumps({'error': {'code': 'research_api_unavailable',
            'message': 'Request did not confirm success; check history before retrying'}}))
        return 1
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)


if __name__ == '__main__':
    sys.exit(main())
