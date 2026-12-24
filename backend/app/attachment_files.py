"""Pure checks of an uploaded PDF and its headers (#106). The server never interprets the PDF."""
import re
import unicodedata
from urllib.parse import quote, unquote_to_bytes

from .research import absolute_url, fail

LIMIT = 20 * 1024 * 1024
MIME = 'application/pdf'
NAME_LIMIT, ENCODED_LIMIT = 200, 4096
CHUNK = 64 * 1024
# The head must be the first bytes of the file and the line must end there. The tail allows any
# TRAILING bytes after the last %%EOF (a line break, padding of a mail gateway or a scanner).
HEAD_BYTES, TAIL_BYTES, TRAILING = 64, 2048, 1024
HEAD = re.compile(rb'%PDF-(?:1\.[0-7]|2\.0)[ \t]*[\r\n]')
TAIL = re.compile(rb'startxref\s+(\d{1,10})\s+%%EOF')
ENCODED = re.compile(r"(?:[A-Za-z0-9\-_.~!*'()]|%[0-9A-Fa-f]{2})+")
DOI = re.compile(r'10\.\d{4,9}/\S+')
JOINERS = {'\u200c', '\u200d'}  # Cf characters that ordinary names use


def refuse(field, message):
    fail('validation_error', message, 422, {'field': field})


def decoded(value, field):
    """A percent-encoded UTF-8 header value. The limit is on the encoded form: h11 bounds all headers together."""
    if len(value) > ENCODED_LIMIT or not ENCODED.fullmatch(value):
        refuse(field, 'A percent-encoded UTF-8 value of at most 4096 bytes is required')
    try:
        return unquote_to_bytes(value).decode('utf-8')
    except UnicodeDecodeError:
        refuse(field, 'A percent-encoded UTF-8 value is required')


def printable(value):
    return all(unicodedata.category(character)[0] != 'C' or character in JOINERS for character in value)


def file_name(header):
    if not header:
        refuse('fileName', 'X-Attachment-Name is required')
    value = unicodedata.normalize('NFC', decoded(header, 'fileName')).strip()
    if (not 1 <= len(value) <= NAME_LIMIT or not printable(value) or '/' in value or '\\' in value
            or not value.lower().endswith('.pdf')):
        refuse('fileName', 'A .pdf file name of at most 200 characters without separators is required')
    return value


def source(header):
    """An optional http(s) URL or DOI."""
    if not header:
        return None
    value = decoded(header, 'source').strip()
    if not value:
        return None
    if not printable(value):
        refuse('source', 'An HTTP(S) URL or a DOI is required')
    if DOI.fullmatch(value) and len(value) <= 256:
        return value
    try:
        return absolute_url(value)
    except ValueError:
        refuse('source', 'An HTTP(S) URL or a DOI is required')


def declared_size(header):
    if header is None or not re.fullmatch(r'[0-9]{1,12}', header) or int(header) == 0:
        refuse('contentLength', 'Content-Length is required')
    size = int(header)
    if size > LIMIT:
        too_large()
    return size


def too_large():
    fail('payload_too_large', 'Attachment exceeds the size limit', 413)


def not_pdf(reason=None):
    fail('unsupported_media_type', 'A complete PDF file is required', 415, {'reason': reason} if reason else None)


def check_pdf(stream, size):
    """Reads only the head and the tail. This finds mislabelled and truncated files; it proves neither a valid
    structure nor a safe file."""
    stream.seek(0)
    if not HEAD.match(stream.read(HEAD_BYTES)):
        not_pdf('pdf_header')
    start = max(0, size - TAIL_BYTES)
    stream.seek(start)
    tail = stream.read(TAIL_BYTES)
    last = None
    for last in TAIL.finditer(tail):
        pass
    if last is None or len(tail) - last.end() > TRAILING or not 0 < int(last[1]) < start + last.start():
        not_pdf('pdf_incomplete')


def disposition(name):
    """Always a download. The plain name is fixed; the real one travels only in its encoded form."""
    return "attachment; filename=\"attachment.pdf\"; filename*=UTF-8''" + quote(name, safe='')
