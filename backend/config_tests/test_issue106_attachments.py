"""#106 attachments without a database: file rules, reference removal, public reads, the upload's outcomes, 0014,
agent guidance and the PAT client."""
import asyncio
from contextlib import contextmanager
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import re
import time
from types import SimpleNamespace
from urllib.parse import quote
from uuid import uuid4

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient
from pydantic import ValidationError
import pytest

from app import attachment_files as files
from app import attachment_refs as refs
from app import attachments
from app.attachment_store import StoreRefused, StoreUnavailable
from app.research import EvidenceInput as Evidence, ResearchError

ROOT = Path(__file__).resolve().parents[1]
ID, OTHER = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb', 'cccccccc-1111-4222-8333-dddddddddddd'
LINK = 'attachment:' + ID


# PDF files -----------------------------------------------------------------------

BODY = b'1 0 obj\n<< /Type /Catalog >>\nendobj\nxref\n0 1\ntrailer\n<< >>\n'
END = b'startxref\n9\n%%EOF'
COMPLETE = {
    'latex': b'%PDF-1.5\n%\xd0\xd4\xc5\xd8\n' + BODY + END + b'\n',
    'word': b'%PDF-1.7\r\n%\xb5\xb5\xb5\xb5\r\n' + BODY + b'startxref\r\n9\r\n%%EOF' + b'\r\n' + BODY + b'startxref\r\n70\r\n%%EOF',
    'browser print': b'%PDF-1.4\n%\xd3\xeb\xe9\xe1\n' + BODY + END + b'\n',
    'carriage returns': b'%PDF-1.4\r%\xe2\xe3\xcf\xd3\r\n' + BODY + b'startxref\r9\r%%EOF\r',
    'linearized': b'%PDF-1.6\r%\xe2\xe3\xcf\xd3\r\n1 0 obj <</Linearized 1/L 900>> endobj\rxref\rstartxref\r\n0\r\n%%EOF\r\n' + BODY + b'startxref\r\n116\r\n%%EOF\r\n',
    'saved again': b'%PDF-1.4\n' + BODY + END + b'\n2 0 obj\n<< /Annots [] >>\nendobj\nstartxref\n88\n%%EOF\n',
    'no final line break': b'%PDF-2.0\n' + BODY + END,
    'space after the version': b'%PDF-1.4 \n' + BODY + END + b'\n',
    'trailing bytes': b'%PDF-1.4\n' + BODY + END + b'\n' + b'\0' * 1023,
    'long': b'%PDF-1.4\n' + b'x' * 300_000 + BODY + END + b'\n',
}
REFUSED = {
    'empty text': (b'hello', 'pdf_header'), 'html': (b'<!DOCTYPE html>' + BODY + END, 'pdf_header'),
    'bytes before the header': (b'\n%PDF-1.4\n' + BODY + END, 'pdf_header'), 'unknown version': (b'%PDF-3.0\n' + BODY + END, 'pdf_header'),
    'header line goes on': (b'%PDF-1.4 <script>\n' + BODY + END, 'pdf_header'),
    'header only': (b'%PDF-1.4\n', 'pdf_incomplete'), 'cut in the middle': (b'%PDF-1.4\n' + BODY * 100, 'pdf_incomplete'),
    'cut inside the end': (b'%PDF-1.4\n' + BODY + END[:-3], 'pdf_incomplete'), 'end without a position': (b'%PDF-1.4\n' + BODY + b'startxref\n%%EOF', 'pdf_incomplete'),
    'position zero': (b'%PDF-1.4\n' + BODY + b'startxref\n0\n%%EOF\n', 'pdf_incomplete'),
    'position beyond the file': (b'%PDF-1.4\n' + BODY + b'startxref\n99999\n%%EOF\n', 'pdf_incomplete'),
    'too many trailing bytes': (b'%PDF-1.4\n' + BODY + END + b'x' * 1025, 'pdf_incomplete'),
}


@pytest.mark.parametrize('name', COMPLETE)
def test_complete_files_of_different_tools_pass(name):
    files.check_pdf(io.BytesIO(COMPLETE[name]), len(COMPLETE[name]))


@pytest.mark.parametrize('name', REFUSED)
def test_other_and_cut_files_are_refused(name):
    data, reason = REFUSED[name]
    with pytest.raises(ResearchError) as caught: files.check_pdf(io.BytesIO(data), len(data))
    assert (caught.value.status, caught.value.details) == (415, {'reason': reason})


def field_of(action, *arguments):
    with pytest.raises(ResearchError) as caught: action(*arguments)
    return caught.value.status, (caught.value.details or {}).get('field')


def test_file_names():
    for name in ('논문 1.pdf', 'A.PDF', "it's (final) *v2*!.pdf", '가' * 196 + '.pdf', '👩\u200d🔬.pdf'):
        assert files.file_name(quote(name, safe='')) == name
    assert files.file_name(quote('논문.pdf'.encode().decode() and '\u1102\u1169\u11ab\u1106\u116e\u11ab.pdf', safe='')) == '논문.pdf'  # NFC
    for header in (None, '', '논문.pdf', 'a.txt', 'a.pdf.exe', quote('a/b.pdf', safe=''), quote('a\\b.pdf', safe=''), quote('a\r\nb.pdf', safe=''),
                   quote('a\u202eb.pdf', safe=''), '%ff.pdf', '%zz.pdf', 'a b.pdf', quote('가' * 197 + '.pdf', safe=''), 'a' * 4093 + '.pdf'):
        assert field_of(files.file_name, header) == (422, 'fileName'), header


def test_sources():
    assert files.source(None) is None and files.source('') is None and files.source('%20') is None
    for value in ('10.1234/abc(1)', 'https://example.org/a?b=c#d', 'http://example.org/논문'):
        assert files.source(quote(value, safe='')) == value
    for value in ('javascript:alert(1)', 'ftp://example.org/a', '10.12/x', 'plain', LINK, 'https://', '/api/research/attachments/' + ID + '/file', 'https://e.org/\r\nX: y'):
        assert field_of(files.source, quote(value, safe='')) == (422, 'source'), value


def test_declared_sizes_and_download_names():
    assert files.declared_size('20971520') == files.LIMIT
    for header in (None, '0', '-1', '1e3', ' 5', '٣'): assert field_of(files.declared_size, header) == (422, 'contentLength'), header
    with pytest.raises(ResearchError) as caught: files.declared_size('20971521')
    assert caught.value.status == 413
    value = files.disposition('논문";\r\nSet-Cookie: a=b.pdf')
    assert value.isascii() and '\r' not in value and '\n' not in value and value.count('"') == 2 and value.startswith('attachment; ')


# References in text ----------------------------------------------------------------

PUBLIC = {
    'link': ('앞 [p.12](attachment:%s#page=12) 뒤', '앞 p.12 뒤'),
    'label is removed too': ('[비밀 파일.pdf p.3](attachment:%s#page=3)', 'p.3'),
    'link title': ('[p.3](attachment:%s#page=3 "비밀.pdf")', 'p.3'),
    'angle brackets': ('[p.3](<attachment:%s#page=3>)', 'p.3'),
    'no page': ('[파일](attachment:%s)', '첨부'), 'page out of range': ('[p](attachment:%s#page=5001)', '첨부'),
    'reference': ('[비밀][a]\n\n[a]: attachment:%s#page=4 "비밀 제목"', 'p.4'),
    'short reference': ('[a] 뒤\n\n[a]: attachment:%s#page=4', 'p.4 뒤'),
    'collapsed reference': ('[a][] 뒤\n\n[a]: <attachment:%s#page=4>', 'p.4 뒤'),
    'autolink': ('<attachment:%s#page=5>', 'p.5'), 'image': ('![비밀](attachment:%s#page=6)', 'p.6'),
    'bare': ('참고 attachment:%s#page=7, 끝', '참고 p.7, 끝'), 'code': ('`attachment:%s#page=8`', '`p.8`'),
    'link in code': ('`[비밀](attachment:%s#page=8)`', '`p.8`'),
    'fence': ('```\n[비밀](attachment:%s#page=8)\n```', '```\np.8\n```'),
    'capitals': ('[p.9](ATTACHMENT:%s#page=9)', 'p.9'), 'slashes': ('attachment://%s#page=9', 'p.9'),
    'entity': ('[p.9](attachment&#58;%s#page=9)', 'p.9'), 'escape': ('[p.9](attachment\\:%s#page=9)', 'p.9'),
    'escaped, bare': ('attachment&colon;%s#page=9', 'p.9'),
    'service address': ('https://site.example/base/api/research/attachments/%s/file#page=2 끝', 'p.2 끝'),
    'service address of agents': ('[비밀](/api/research/agent/v1/attachments/%s/file)', '첨부'),
    'html': ('<a href="attachment:%s#page=2">비밀.pdf</a> 끝', 'p.2 끝'), 'html never closed': ('<a href="attachment:%s#page=2">남음', 'p.2남음'),
    'image inside a link': ('[![비밀](https://e.org/a.png)](attachment:%s#page=2)', 'p.2'),
    'CRLF reference': ('[비밀.pdf][r]\r\n\r\n[r]: attachment:%s#page=12\r\n다음 문장', 'p.12\n\n\n다음 문장'),
    'CR reference': ('[비밀.pdf][r]\r\r[r]: attachment:%s#page=12\r다음 문장', 'p.12\n\n\n다음 문장'),
    'escaped bracket in the label': ('[비밀.pdf][r\\]x]\n\n[r\\]x]: attachment:%s#page=12', 'p.12'),
    'escaped bracket in the text': ('[비밀\\].pdf][r]\n\n[r]: attachment:%s#page=12', 'p.12'),
    'label in another case and spacing': ('[비밀.pdf][A  b]\n\n[a B]: attachment:%s#page=12', 'p.12'),
    'states': ('[비밀](/api/research/attachments?ids=%s)', '첨부'), 'states, bare': ('앞 https://e.org/b/api/research/attachments/?x=1&ids=%s,x 뒤', '앞 첨부 뒤'),
    'states of several': ('[비밀](https://e.org/api/research/attachments?ids=x,%s%%2C' + OTHER + '&y=1) 뒤', '첨부 뒤'),
    'percent-encoded': ('[비밀](https://e.org/api/research/attachments%%3Fids=%s)', '첨부'),
    'formatted label': ('[**비밀** `a]b`](attachment:%s#page=2)', 'p.2'),
}


@pytest.mark.parametrize('name', PUBLIC)
def test_public_text_keeps_only_the_page(name):
    given, shown = PUBLIC[name]
    result = refs.public_markdown(given % ID)
    assert result.strip() == shown and ID not in result and '비밀' not in result and 'attachment' not in result.lower()
    assert refs.public_markdown(result) == result


UNSURE = {
    'long title of a definition': '[비밀.pdf][ref]\n\n[ref]: <attachment:%s#page=12> "' + '가' * 1001 + '"',
    'no valid definition': '[비밀.pdf][r]\n\n[r]: attachment:%s "x" y', 'no valid definition, escaped': '[비밀.pdf][r]\n\n[r]:attachment\\:%s "x" y',
    'no valid target': '[비밀.pdf](attachment:%s "x" y)', 'no valid target, escaped': '[비밀.pdf](\nattachment\\:%s "x" y)',
    'label of two definitions': '[비밀.pdf][r]\n\n[r]: https://e.org "' + '가' * 1001 + '"\n[r]: attachment:%s',
    'reference in code': '`[비밀.pdf][r]`\n\n[r]: attachment:%s', 'empty target': '[비밀.pdf]()\n\n[비밀.pdf]: attachment:%s',
    'reference cut by code': '`[`비밀.pdf`][r]\n\n[r]: attachment:%s',
    'link around a reference': '[비밀 [p.1](attachment:%s#page=1) 글](https://e.org)',
    'nested deeper than the parser goes': '> ' * 70 + '[비밀.pdf](attachment:%s)', 'too many brackets': '[' * 20_001 + '비밀](attachment:%s)',
}


@pytest.mark.parametrize('name', UNSURE)
def test_what_is_not_surely_resolved_is_refused_and_never_shown(name):
    text = UNSURE[name] % ID
    with pytest.raises(refs.Unresolved): refs.resolve_markdown(text)
    assert refs.public_markdown(text) == refs.WITHHELD
    material = {'id': OTHER, 'title': '자료', 'content': text, 'sourceUrl': 'https://e.org'}
    value = {'documentId': ID, 'title': '문서', 'content': '본문', 'materials': [material]}
    for given, item in ((value, {'type': 'material', 'id': OTHER}), ({**value, 'content': text}, {'type': 'document', 'id': ID})):
        with pytest.raises(ResearchError) as caught: refs.public_document(given, publishing=True)
        assert (caught.value.status, caught.value.code, caught.value.details) == (422, 'validation_error', {'reason': refs.UNRESOLVED, 'item': item})
    shown = refs.public_document(value)
    assert (shown['content'], shown['materials'][0]['content']) == ('본문', refs.WITHHELD)


def test_an_unsure_post_is_refused_and_an_old_one_withheld():
    from app.post_blocks import canonicalize
    text = '[비밀.pdf][r] [r]: ' + LINK
    given = {**snapshot(content=document(paragraph({'text': text}))), 'materials': [{'id': OTHER, 'title': 'M', 'sourceUrl': 'https://e.org'}]}
    with pytest.raises(ResearchError) as caught: refs.public_post(given, publishing=True)
    assert caught.value.details == {'reason': refs.UNRESOLVED, 'item': {'type': 'post', 'id': OTHER}}
    shown = refs.public_post(given)
    assert shown['textProjection'].strip() == refs.WITHHELD and '비밀' not in json.dumps(shown, ensure_ascii=False)
    canonicalize(shown['content'])  # still a valid document
    given = snapshot(materials=[{'id': ID, 'title': text, 'sourceUrl': 'https://e.org'}])
    with pytest.raises(ResearchError) as caught: refs.public_post(given, publishing=True)
    assert caught.value.details['item'] == {'type': 'material', 'id': ID} and refs.public_post(given)['materials'][0]['title'] == refs.WITHHELD


def test_ordinary_text_around_references_is_published():
    link = '[p.12](' + LINK + '#page=12)'
    for given in ('**' + link + '**입니다', '- 하나 ' + link + '\n- [글](https://e.org/a_(b)) ' + link, '| a | b |\n|---|---|\n| ' + link + ' | `x` |',
                  '> 인용 ' + link + '\n\n```py\na[0](1)\n```', '값 a[1], [x], [ ] 할 일 ' + link, '각주[^1] ' + link + '\n\n[^1]: https://e.org', '<b>굵게</b> ' + link):
        assert refs.resolve_markdown(given) == given.replace(link, 'p.12')


def test_every_owner_state_gives_the_same_text_and_the_rest_stays():
    text = '# 제목\n\n[p.1](attachment:%s#page=1) 과 [다른 글](https://e.org/x) `code` [a]\n\n[a]: https://e.org/a "t"\n'
    assert refs.public_markdown(text % ID) == refs.public_markdown(text % OTHER) == text.replace('[p.1](attachment:%s#page=1)', 'p.1')
    for plain in ('', '첨부', 'attachment: 없음', 'attachment:' + ID[:-1], 'https://e.org/attachments/' + ID, '[p.1](https://e.org)'):
        assert refs.public_markdown(plain) == plain
    assert refs.public_markdown('[p.1](' + LINK + '#page=1)[p.2](' + LINK + '#page=2)') == 'p.1p.2'
    assert refs.references('[p.1](' + LINK + '#page=1) ' + LINK.upper() + '#page=1 attachment:' + OTHER) == [(ID, 1), (OTHER, None)]


TAIL = '](' + LINK + '#page=1)'
HOSTILE = ('[' * 200_000 + TAIL, '[' * 19_000 + TAIL, '![' * 19_000 + TAIL, '`' * 100_000 + ' ' + LINK, '[a]' * 70_000 + TAIL, '<a ' * 70_000 + LINK, '(' * 200_000 + LINK,
                  '[x](' * 50_000 + LINK, '\\' * 200_001 + TAIL, '&#58;' * 40_000 + LINK, ('[a][b] ' * 30_000) + '\n\n[b]: ' + LINK,
                  '[a]: ' * 40_000 + LINK, ('`' + LINK + '` ') * 4_000, ('[a](' + LINK + ' "') * 3_000,
                  '*a' * 90_000 + TAIL, '> ' * 90_000 + TAIL, '<' * 190_000 + LINK, '/api/research/attachments?' * 7_000 + ID,
                  ''.join('[a%d]: %s\n' % (i, LINK) for i in range(3_500)))


@pytest.mark.parametrize('number', range(len(HOSTILE)))
def test_hostile_text_stays_fast_and_clean(number):
    started = time.perf_counter()
    assert ID not in refs.public_markdown(HOSTILE[number]) and ID not in refs.public_line(HOSTILE[number])
    assert time.perf_counter() - started < 5


def document(*blocks):
    return {'format': 'post-blocks', 'version': 1, 'blocks': list(blocks)}


def paragraph(*runs):
    return {'id': str(uuid4()), 'type': 'paragraph', 'runs': [{'marks': [], **run} for run in runs]}


def snapshot(**changes):
    from app.post_blocks import text_projection
    content = changes.pop('content', document(paragraph({'text': '깨끗한 글'})))
    return {'postId': OTHER, 'slug': 's', 'title': '제목', 'description': '', 'content': content, 'textProjection': text_projection(content),
            'tags': ['역사'], 'documents': [], 'materials': [], 'author': {'login': 'octo', 'name': None}, 'publishedAt': '2026-12-01T00:00:00.000000Z', **changes}


def test_old_post_releases_are_shown_clean():
    split = paragraph({'text': 'attach'}, {'text': 'ment:' + ID[:9], 'marks': ['bold']}, {'text': ID[9:] + '#page=4'})
    linked = paragraph({'text': '비밀', 'link': LINK + '#page=5'}, {'text': '.pdf', 'marks': ['bold'], 'link': LINK + '#page=5'}, {'text': ' 뒤'})
    image = {'id': str(uuid4()), 'type': 'image', 'imageId': str(uuid4()), 'alt': '그림 ' + LINK, 'caption': [{'text': LINK + '#page=6', 'marks': []}]}
    shown = refs.public_post(snapshot(content=document(split, linked, image), title='글 ' + LINK + '#page=1', tags=['역사', LINK],
        materials=[{'id': OTHER, 'title': 'M ' + LINK, 'sourceUrl': 'https://e.org/api/research/attachments/' + ID + '/file'}]))
    blocks = shown['content']['blocks']
    assert [''.join(run['text'] for run in block['runs']) for block in blocks[:2]] == ['p.4', 'p.5 뒤'] and not any('link' in run for run in blocks[1]['runs'])
    assert blocks[2]['alt'] == '그림 첨부' and blocks[2]['caption'][0]['text'] == 'p.6'
    assert (shown['title'], shown['tags'], shown['materials'][0]['title'], shown['materials'][0]['sourceUrl']) == ('글 p.1', ['역사'], 'M 첨부', '')
    assert ID not in json.dumps(shown, ensure_ascii=False) and '비밀' not in shown['textProjection'] and 'p.4' in shown['textProjection']
    untouched = snapshot()
    assert refs.public_post(untouched) == untouched


def test_state_addresses_count_everywhere():
    from app.research import absolute_url
    for address in ('https://e.org/api/research/attachments?ids=' + ID, 'https://e.org/b/api/research/attachments/?a=b&ids=x%2C' + ID,
                    'https://e.org/api/research/attachments/' + ID.replace('-', '%2D'), 'https://e.org/api/research/agent/v1/attachments?ids=' + ID):
        with pytest.raises(ValueError): absolute_url(address)
        assert refs.public_source(address) == '' and refs.is_address('[a](' + address + ')')
    states = 'https://e.org/api/research/attachments?ids=' + OTHER + ',' + ID
    shown = refs.public_post(snapshot(title='글 ' + states, tags=[states, 'a'], content=document(paragraph({'text': '비밀', 'link': states}, {'text': ' 뒤'}))))
    assert (shown['title'], shown['tags'], shown['textProjection'].strip()) == ('글 첨부', ['a'], '첨부 뒤')
    for other in ('https://e.org/api/research/attachments', 'https://e.org/?ids=' + ID, 'https://e.org/api/research/materials?ids=' + ID):
        assert absolute_url(other) and refs.public_source(other) == other


def test_search_and_tags_use_what_readers_see():
    from app import post_publications as pp
    row = SimpleNamespace(id=uuid4(), snapshot=snapshot(content=document(paragraph({'text': '비밀논문', 'link': LINK + '#page=5'}, {'text': ' 본문'}))))
    assert pp.matches(row, '본문') and pp.matches(row, 'P.5') and not pp.matches(row, '비밀논문') and not pp.matches(row, ID)

    def sql(query):
        from sqlalchemy.dialects import postgresql
        return str(query.compile(dialect=postgresql.dialect(), compile_kwargs={'literal_binds': True}))
    assert str(row.id) in sql(pp.live_filters(q='본문', changed=[row])) and 'NOT IN' in sql(pp.live_filters(q='본문', changed=[row]))
    assert sql(pp.live_filters(q='비밀논문', changed=[row])).count(str(row.id)) == 1  # excluded, and not found by its public text
    assert 'false' in sql(pp.live_filters(tag=LINK)).lower()
    ref = pp.post_ref(SimpleNamespace(snapshot=snapshot(title=LINK + '#page=2', tags=[LINK, 'a'])))
    assert (ref['title'], ref['tags']) == ('p.2', ['a'])


ENCODED_LINKS = ('https://e.org/api/research/attachments/' + ID.replace('-', '%2D'), 'https://e.org/api/research/attachments%3Fids=' + ID,
                 'https://e.org/%61pi/research/attachments/' + ID, 'https://e.org/api/research/attachments&#47;' + ID,
                 'https://e.org/api/research/attachments&sol;' + ID, 'https://e.org/api/research\\/attachments/' + ID)


def test_a_search_never_uses_the_stored_text_of_a_changed_release():
    from app import post_publications as pp

    def stored(value):  # As PostgreSQL writes jsonb: the same separators, no ASCII escapes.
        return re.search(refs.CANDIDATE, json.dumps(value, ensure_ascii=False), re.IGNORECASE | re.ASCII) is not None

    def release(*runs, **changes): return SimpleNamespace(id=uuid4(), snapshot=snapshot(content=document(paragraph(*runs)), **changes))
    changed = [release({'text': '비밀논문', 'link': link}, {'text': ' 본문'}) for link in ENCODED_LINKS]
    changed += [release({'text': 'attach'}, {'text': 'ment:' + ID, 'marks': ['bold']}, {'text': '\n본문'}),
                release({'text': '본문'}, title='[비밀논문](https://e.org/api/research/attachments?ids=x,' + ID + ') ' + LINK),
                release({'text': '[비밀논문][r] [r]: ' + LINK})]
    same = [release({'text': '본문', 'link': link}) for link in ('https://e.org/%EA%B0%80', 'https://e.org/a%20b', 'https://e.org/?a=1&b=2', 'https://e.org/&copy;')]
    assert [stored(row.snapshot) for row in changed] == [True] * len(changed) and [stored(row.snapshot) for row in same] == [False, True, False, True]
    assert not stored(snapshot(title='ſ https://e.org/api/reſearch/attachments/' + ID)) and not refs.is_plain_address('/api/reſearch/attachments/' + ID)
    found = pp.withheld(SimpleNamespace(scalars=lambda query: SimpleNamespace(all=lambda: changed + same)))
    assert found == changed
    assert not any(pp.matches(row, q) for row in found for q in ('비밀논문', ID, '%2D'))
    assert all(pp.matches(row, '첨부') for row in found) and all(pp.matches(row, '본문') for row in found[:-1])


def test_public_document_routes_clean_old_releases(monkeypatch):
    from app import publications
    bundle = {'id': str(uuid4()), 'documentId': str(uuid4()), 'title': '문서 ' + LINK, 'content': '본문 [비밀](' + LINK + '#page=3)', 'publishedAt': 'x', 'author': {},
              'materials': [{'id': OTHER, 'title': '자료', 'content': LINK + '#page=4', 'sourceUrl': 'https://e.org/api/research/attachments/' + ID}]}
    monkeypatch.setattr(publications, 'require_publication_schema', lambda db: None)
    monkeypatch.setattr(publications, 'current_publication', lambda db, **chosen: SimpleNamespace(snapshot=bundle))

    @contextmanager
    def sessions():
        yield SimpleNamespace(scalars=lambda query: SimpleNamespace(all=lambda: [SimpleNamespace(snapshot=bundle)]))
    app = FastAPI()
    publications.register_publications(app, None, sessions, SimpleNamespace(base_path=''), JSONResponse, None)
    client = TestClient(app)
    base = '/api/public/documents'
    for path in (base + '/' + bundle['documentId'], '/api/public/releases/' + bundle['id']):
        value = client.get(path).json()
        assert (value['title'], value['content'], value['materials'][0]['content'], value['materials'][0]['sourceUrl']) == ('문서 첨부', '본문 p.3', 'p.4', '')
    material = client.get(base + '/' + bundle['documentId'] + '/materials/' + OTHER).json()
    assert (material['content'], material['sourceUrl']) == ('p.4', '')
    assert client.get(base).json()['items'][0]['title'] == '문서 첨부'


# The upload's outcomes -------------------------------------------------------------

class Storage:
    """Replays planned answers: an exception to raise, or a value to return."""
    def __init__(self, **plan): self.plan, self.calls = plan, []

    async def answer(self, name):
        self.calls.append(name)
        result = self.plan.get(name)
        if isinstance(result, Exception): raise result
        return result

    async def size(self, identity): return await self.answer('size')
    async def put(self, identity, stream, size, sha256): return await self.answer('put')


def attempt(monkeypatch, storage, *, number=1, reserve=None, finish=None):
    """Run store_upload with planned database steps: (result or error, settled outcome, swept, noted)."""
    log = SimpleNamespace(settled=None, swept=[], noted=[], keys=[])
    reservation = attachments.Reservation(uuid4(), number)
    plans = {'reserve': list(reserve or [(None, reservation)]), 'finish': list(finish or [{'id': 'done'}])}

    def step(name):
        def action(store, *arguments):
            result = plans[name].pop(0)
            if isinstance(result, Exception): raise result
            return result
        return action
    monkeypatch.setattr(attachments, 'reserve', step('reserve'))
    monkeypatch.setattr(attachments, 'finish', step('finish'))
    monkeypatch.setattr(attachments, 'settle', lambda sessions, given, outcome: setattr(log, 'settled', outcome))

    async def sweep(service, sessions, run, *, limit=3, identity=None):
        log.swept.append(identity)
        return 1
    monkeypatch.setattr(attachments, 'sweep', sweep)

    @contextmanager
    def access(key):
        log.keys.append(key)
        yield 'store'

    async def run(action, *arguments): return action(*arguments)
    upload = attachments.Upload(uuid4(), uuid4(), 'a.pdf', None, 3, 'h')
    spool = SimpleNamespace(stream=None, size=3, hash=hashlib.sha256(b'abc'))
    try:
        log.result = asyncio.run(attachments.store_upload(SimpleNamespace(store=storage), access, None, upload, spool, run,
                                                          lambda store, done: log.noted.append(done)))
    except ResearchError as error:
        log.result = error.code
    assert set(log.keys) == {upload.key}
    log.reservation = reservation
    return log


def test_a_first_upload_puts_and_finishes(monkeypatch):
    storage = Storage()
    log = attempt(monkeypatch, storage)
    assert log.result == {'id': 'done'} and storage.calls == ['put'] and log.settled is None and log.noted == [{'id': 'done'}]


def test_an_earlier_result_transfers_nothing(monkeypatch):
    storage = Storage()
    log = attempt(monkeypatch, storage, reserve=[({'id': 'earlier'}, None)])
    assert log.result == {'id': 'earlier'} and storage.calls == [] and log.noted == [{'id': 'earlier'}]


@pytest.mark.parametrize('number,plan,settled', [
    (1, {'put': StoreRefused('status 403')}, 'nothing'), (1, {'put': StoreUnavailable('timeout')}, 'unknown'),
    (2, {'size': None, 'put': StoreRefused('status 403')}, 'unknown'), (2, {'size': StoreUnavailable('timeout')}, 'unknown'),
    (2, {'size': 2}, 'unknown')])
def test_a_failed_transfer_settles_by_what_is_known(monkeypatch, number, plan, settled):
    log = attempt(monkeypatch, Storage(**plan), number=number)
    assert (log.result, log.settled, log.noted) == ('attachment_store_unavailable', settled, [])


def test_a_retry_uses_the_object_that_is_already_there(monkeypatch):
    storage = Storage(size=3)
    assert attempt(monkeypatch, storage, number=2).result == {'id': 'done'} and storage.calls == ['size']


@pytest.mark.parametrize('error,settled', [
    (ResearchError('not_found', '', 404), 'discard'), (ResearchError('attachment_limit_exceeded', '', 409), 'discard'),
    (ResearchError('attachment_store_unavailable', '', 503), 'unknown'), (ResearchError('rate_limited', '', 429), 'unknown')])
def test_a_refused_finish_discards_and_an_unclear_one_waits(monkeypatch, error, settled):
    log = attempt(monkeypatch, Storage(), finish=[error])
    assert (log.result, log.settled) == (error.code, settled)
    assert log.swept == ([log.reservation.id] if settled == 'discard' else [])


def test_a_full_store_is_swept_once_and_tried_again(monkeypatch):
    full = ResearchError('attachment_capacity_reached', '', 409)
    reservation = attachments.Reservation(uuid4(), 1)
    log = attempt(monkeypatch, Storage(), reserve=[full, (None, reservation)])
    assert log.result == {'id': 'done'} and log.swept == [None]
    assert attempt(monkeypatch, Storage(), reserve=[full, full]).result == 'attachment_capacity_reached'


def test_sweep_keeps_the_ledger_of_objects_it_could_not_delete(monkeypatch):
    gone, kept, forgotten = uuid4(), uuid4(), []

    class Store:
        async def delete(self, identity):
            if identity == kept: raise StoreUnavailable('timeout')
    monkeypatch.setattr(attachments, 'claim', lambda sessions, limit, identity: [kept, gone])
    monkeypatch.setattr(attachments, 'forget', lambda sessions, identity: forgotten.append(identity))

    async def run(action, *arguments): return action(*arguments)
    assert asyncio.run(attachments.sweep(SimpleNamespace(store=Store()), None, run)) == 1 and forgotten == [gone]
    monkeypatch.setattr(attachments, 'claim', None)  # without a store nothing is even claimed
    assert asyncio.run(attachments.sweep(SimpleNamespace(store=None), None, run)) == 0


# Evidence, results and lint --------------------------------------------------------

def test_evidence_accepts_a_page_instead_of_a_locator():
    base = {'itemId': ID, 'versionId': OTHER}
    entry = Evidence.model_validate({**base, 'attachment': {'id': ID, 'page': 12}})
    assert entry.point() == (ID, 12) and Evidence.model_validate({**base, 'locator': 'p. 3'}).point() is None
    for bad in ({}, {'attachment': None}, {'attachment': {'id': ID}}, {'attachment': {'id': ID, 'page': 0}},
                {'attachment': {'id': ID, 'page': 5001}}, {'attachment': {'id': 'x', 'page': 1}}, {'attachment': {'id': ID, 'page': 1, 'name': 'a'}}):
        with pytest.raises((ValidationError, ResearchError)): Evidence.model_validate({**base, **bad})


def test_text_save_results_are_checked_against_the_request():
    from app.research_results import success
    arguments = {'mutationId': OTHER, 'attachmentId': ID, 'pages': [{'page': 1, 'text': 'a'}, {'page': 2, 'text': ''}]}
    value = {'id': ID, 'version': 1, 'savedPages': 2, 'textPages': 3, 'pageCount': 9}
    assert success('research_attachment_text_save', value, arguments)
    for change in ({'id': OTHER}, {'savedPages': 1}, {'textPages': 1}, {'pageCount': 2}, {'extra': 1}):
        assert not success('research_attachment_text_save', {**value, **change}, arguments), change


def test_lint_reports_deleted_and_unknown_attachments():
    from app.research_lint import check
    item = SimpleNamespace(id=uuid4(), kind='document')
    version = SimpleNamespace(title='문서', content='', bibliography=None)
    result = check([item], {item.id: version}, [], 200, {item.id: [(ID, 3, True), (OTHER, None, False)]})
    assert result['counts']['missing_attachment'] == 2
    assert [(found['attachmentId'], found['page'], found['deleted']) for found in result['items']] == [(ID, 3, True), (OTHER, None, False)]


# 0014 --------------------------------------------------------------------------------

def test_0014_is_additive_and_matches_its_contract_and_models():
    from app.attachment_models import Attachment, AttachmentObject, AttachmentPage
    from app.schema_contract import normalize
    sql = (ROOT / 'db/research_0014_material_attachments.sql').read_text()
    contract = json.loads((ROOT / 'db/research_0014_material_attachments_contract.json').read_text())
    code = '\n'.join(line for line in sql.splitlines() if not line.startswith('--'))
    statements = [' '.join(statement.split()) for statement in code.split(';') if statement.strip()]
    assert all(statement.startswith(("SET LOCAL lock_timeout = '10s'", 'CREATE TABLE research.attachment', 'CREATE INDEX research_attachment_',
                                     'CREATE UNIQUE INDEX research_attachment_', 'REVOKE ALL ON research.attachment', 'GRANT SELECT,INSERT,UPDATE')) for statement in statements)
    assert [statement for statement in statements if statement.startswith('GRANT')] == [
        'GRANT SELECT,INSERT,UPDATE,DELETE ON research.attachment_objects,research.attachment_pages TO anxious_api',
        'GRANT SELECT,INSERT,UPDATE ON research.attachments TO anxious_api']
    assert set(contract) == {'attachment_objects', 'attachments', 'attachment_pages'}
    for model in (AttachmentObject, Attachment, AttachmentPage):
        table = contract[model.__tablename__]
        assert {column.name: column.nullable for column in model.__table__.columns} == {name: value[1] for name, value in table['columns'].items()}
        assert [column.name for column in model.__table__.primary_key] == table['primary']
        for name, expression in table['checks'].items():
            body = code.split('CONSTRAINT ' + name + ' CHECK ')[1]
            depth = 0
            for position, character in enumerate(body):
                depth += (character == '(') - (character == ')')
                if depth == 0: break
            assert normalize(body[:position + 1]) == normalize(expression), name
        for name, index in table['indexes'].items():
            wanted = 'CREATE ' + ('UNIQUE ' if index['unique'] else '') + 'INDEX ' + name + ' ON research.' + model.__tablename__ + '(' + ','.join(index['columns']) + ')'
            assert any(statement.startswith(wanted) for statement in statements), name


def test_0014_chain_serving_restore_and_no_downgrade():
    from app.research_schema_contract import SERVED, since
    path = ROOT / 'research_alembic/versions/0014_material_attachments.py'
    spec = importlib.util.spec_from_file_location('m0014', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    assert (module.revision, module.down_revision) == ('0014_material_attachments', '0013_post_comments')
    with pytest.raises(RuntimeError): module.downgrade()
    assert SERVED[-1] == '0014_material_attachments' and not since('0013_post_comments', '0014_material_attachments')
    assert "inputs.append('research_0014_material_attachments.sql')" in (ROOT / 'app/restore_research.py').read_text()
    chunks = [chunk.strip() for chunk in (ROOT / 'db/research_0014_material_attachments.sql').read_text().split(';')]
    assert [chunk.split()[0] for chunk in chunks if chunk.startswith(('GRANT ', 'REVOKE '))] == ['REVOKE', 'GRANT', 'GRANT']


@pytest.mark.parametrize('marker,store,enabled', [('0013_post_comments', object(), False), ('0014_material_attachments', None, False),
                                                  ('0014_material_attachments', object(), True)])
def test_attachments_need_both_the_schema_and_a_store(marker, store, enabled):
    db = SimpleNamespace(execute=lambda query: SimpleNamespace(scalar_one=lambda: marker))
    holder = SimpleNamespace(db=db, attachments=SimpleNamespace(store=store))
    assert attachments.enabled(holder) is enabled
    if not enabled:
        with pytest.raises(ResearchError) as caught: attachments.require_enabled(holder)
        assert (caught.value.code, caught.value.status) == ('attachments_disabled', 409)


# Agents --------------------------------------------------------------------------------

def test_guidance_is_in_the_skill_and_the_site_text():
    from app.attachment_rules import rules
    assert rules() in (ROOT / 'client/anxious-research-pat/SKILL.md').read_text()
    assert '{attachment_rules()}' in (ROOT / 'app/pat_distribution.py').read_text()


spec = importlib.util.spec_from_file_location('attachment_pat_client', ROOT / 'client/anxious-research-pat/scripts/pat-client.py')
pat = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pat)
PDF = COMPLETE['latex']


@pytest.fixture
def remote(monkeypatch, tmp_path):
    """A fake HTTPS server and a private token file."""
    token = tmp_path / 'private'
    token.mkdir(mode=0o700)
    (token / 'pat').write_text('rpat1.' + ID + '.' + 'a' * 43)
    (token / 'pat').chmod(0o600)
    state = SimpleNamespace(sent=[], status=200, headers={}, body=b'{}', directory=tmp_path)

    class Connection:
        def __init__(self, *arguments, **options): pass

        def request(self, method, path, body=None, headers=None):
            state.sent.append((method, path, body.read() if hasattr(body, 'read') else body, headers))

        def getresponse(self):
            stream = io.BytesIO(state.body)
            return SimpleNamespace(status=state.status, read=stream.read, getheader=lambda name: state.headers.get(name))

        def close(self): pass
    monkeypatch.setattr(pat.http.client, 'HTTPSConnection', Connection)

    def run(*arguments):
        return pat.main(['--origin', 'https://site.example', '--credential-file', str(token / 'pat'), *arguments])
    state.run = run
    return state


def test_client_uploads_one_file(remote, capsys):
    path = remote.directory / '논문 1.pdf'
    path.write_bytes(PDF)
    remote.status, remote.body = 201, json.dumps({'id': ID, 'sha256': hashlib.sha256(PDF).hexdigest()}).encode()
    given = ('attachment-upload', '--material', OTHER, '--file', str(path), '--mutation-id', ID, '--source', '10.1234/abc')
    assert remote.run(*given) == 0 and json.loads(capsys.readouterr().out)
    method, url, body, headers = remote.sent[0]
    assert (method, url, body) == ('POST', '/api/research/agent/v1/materials/' + OTHER + '/attachments', PDF)
    assert files.file_name(headers['X-Attachment-Name']) == '논문 1.pdf' and files.source(headers['X-Attachment-Source']) == '10.1234/abc'
    assert headers['Content-Length'] == str(len(PDF)) and headers['Idempotency-Key'] == ID and headers['Content-Type'] == 'application/pdf'
    remote.body = json.dumps({'id': ID, 'sha256': '0' * 64}).encode()
    assert remote.run(*given) != 0  # the service stored something else


def test_client_encodes_like_the_browser_and_stops_at_the_limit(remote):
    path = remote.directory / 'a.pdf'
    path.write_bytes(PDF)
    given = ('attachment-upload', '--material', OTHER, '--file', str(path), '--mutation-id', ID, '--name', "!*'()-_.~ 가.pdf", '--source')
    base = 'https://e.org/'
    for source in (base + '!' * 2000, base + '!' * (4096 - len(pat.header(base)))):
        remote.sent.clear()
        remote.run(*given, source)
        sent = remote.sent[0][3]
        assert sent['X-Attachment-Name'] == "!*'()-_.~%20%EA%B0%80.pdf" and files.source(sent['X-Attachment-Source']) == source
    remote.sent.clear()
    assert remote.run(*given, base + '!' * (4097 - len(pat.header(base)))) != 0 and remote.sent == []


def test_client_downloads_only_a_verified_new_file(remote, capsys):
    output = remote.directory / 'out.pdf'
    given = ('attachment-download', '--attachment', ID, '--output', str(output))
    remote.body, remote.headers = PDF[:-5], {'X-Attachment-SHA256': hashlib.sha256(PDF).hexdigest()}
    assert remote.run(*given) != 0 and not output.exists() and not list(remote.directory.glob('.attachment-*'))
    remote.body = PDF
    assert remote.run(*given) == 0 and output.read_bytes() == PDF and output.stat().st_mode & 0o777 == 0o600
    calls = len(remote.sent)
    assert remote.run(*given) != 0 and len(remote.sent) == calls  # never overwrites, never asks


@pytest.mark.parametrize('arguments', [
    ('attachment-upload', '--material', ID, '--file', '/x.pdf'), ('attachment-download', '--attachment', ID),
    ('attachment-download', '--attachment', ID, '--output', '/tmp/x', '--material', ID), ('research_list', '--file', '/x.pdf')])
def test_client_refuses_incomplete_or_foreign_options(remote, arguments):
    assert remote.run(*arguments) != 0 and remote.sent == []
