"""#137 comments: anchors, positions on later versions, idempotency references, agent wiring and 0013 (no database)."""
import copy
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import uuid

import pytest

from app.post_block_markdown import convert
from app.post_blocks import canonicalize, markdown_projection
from app.post_comment_anchors import PIECE_LIMIT, QUOTE_LIMIT, build, locator, pieces, quote_of
from app.research import ResearchError, Store

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = json.loads((ROOT / 'contracts/post-comments-v1/anchors.json').read_text())
LONG = '이 문장은 문서에서 하나뿐인 긴 문장입니다.'


def locate(doc, value):
    return locator(doc)(value)


def node():
    return str(uuid.uuid4())


def paragraph(text, identity=None, **extra):
    return {'id': identity or node(), 'type': 'paragraph', 'runs': [{'text': text, 'marks': []}] if text else [], **extra}


def document(*blocks):
    return canonicalize({'format': 'post-blocks', 'version': 1, 'blocks': list(blocks)})


def anchor(doc, first, start, last, end):
    ids = [identity for identity, _ in pieces(doc)]
    opening, closing = {'blockId': ids[first], 'offset': start}, {'blockId': ids[last], 'offset': end}
    texts = [text for _, text in pieces(doc)][first:last + 1]
    texts[-1] = texts[-1][:end]; texts[0] = texts[0][start:]
    return build(doc, opening, closing, '\n'.join(texts))


def select(doc, index, quote):
    start = pieces(doc)[index][1].index(quote)
    return anchor(doc, index, start, index, start + len(quote))


def text_at(doc, position):
    """The text a `same` position points at, read back from the document."""
    texts, ids = dict(pieces(doc)), position['blockIds']
    assert ids[0] == position['start']['blockId'] and ids[-1] == position['end']['blockId']
    cut = [texts[identity] for identity in ids]
    cut[-1] = cut[-1][:position['end']['offset']]; cut[0] = cut[0][position['start']['offset']:]
    return '\n'.join(cut)


def resaved(doc, change=lambda text: text):
    """A markdown save: every block id is new."""
    return convert(change(markdown_projection(doc)), node())[0]


def edited(doc, change):
    value = copy.deepcopy(doc)
    change(value['blocks'])
    return canonicalize(value)


# Anchors --------------------------------------------------------------------

def test_fixture_text_nodes_and_valid_ranges():
    doc = canonicalize(FIXTURE['document'])
    assert [identity for identity, _ in pieces(doc)] == FIXTURE['textNodes']
    for case in FIXTURE['valid']:
        value = build(doc, case['start'], case['end'], case['quote'])
        assert quote_of(value) == case['quote'], case['name']
        position = locate(doc, value)
        assert (position['state'], position['start'], position['end']) == ('same', case['start'], case['end']), case['name']
        assert text_at(doc, position) == '\n'.join(filter(None, case['quote'].split('\n'))), case['name']
        assert json.loads(json.dumps(value)) == value  # stored as jsonb


@pytest.mark.parametrize('case', FIXTURE['rejected'], ids=lambda case: case['name'])
def test_fixture_rejections(case):
    with pytest.raises(ResearchError) as error:
        build(canonicalize(FIXTURE['document']), case['start'], case['end'], case['quote'])
    assert (error.value.code, error.value.status, error.value.details['reason']) == ('validation_error', 422, case['reason'])


def test_quote_and_block_limits():
    doc = document(paragraph('가' * (QUOTE_LIMIT + 1)), *[paragraph('나') for _ in range(PIECE_LIMIT + 1)])
    assert quote_of(anchor(doc, 0, 0, 0, QUOTE_LIMIT)) == '가' * QUOTE_LIMIT
    assert len(anchor(doc, 1, 0, PIECE_LIMIT, 1)['segments']) == PIECE_LIMIT
    for arguments, reason, limit in (((0, 0, 0, QUOTE_LIMIT + 1), 'quote_too_long', QUOTE_LIMIT),
                                     ((1, 0, PIECE_LIMIT + 1, 1), 'too_many_blocks', PIECE_LIMIT)):
        with pytest.raises(ResearchError) as error: anchor(doc, *arguments)
        assert error.value.code == 'content_limit_exceeded' and error.value.details == {'reason': reason, 'limit': limit}


# Positions by block id --------------------------------------------------------

def test_other_blocks_edited_added_moved_and_restored():
    doc = document(paragraph('첫 문단'), paragraph('둘째 문단에서 고른 부분'), paragraph('셋째'))
    value = select(doc, 1, '고른')
    target = doc['blocks'][1]['id']
    changes = (
        lambda blocks: blocks[0]['runs'][0].update(text='고른 고른 고른'),
        lambda blocks: blocks.insert(0, paragraph('둘째 문단에서 고른 부분')),
        lambda blocks: blocks.append(blocks.pop(1)),
        lambda blocks: blocks[1]['runs'][0].update(marks=['bold']),
        lambda blocks: blocks.pop(0),
    )
    for change in changes:
        latest = edited(doc, change)
        position = locate(latest, value)
        assert position['state'] == 'same' and position['blockIds'] == [target] and text_at(latest, position) == '고른'
    assert locate(doc, value)['start'] == value['start']  # an old version restored as the newest one


FAR = '이 문단에는 서로 다른 말만 이어지도록 길게 적어 둔 설명이 하나 들어 있습니다. '
TAIL = ' 그 뒤에도 앞과 겹치지 않는 내용으로 서른두 글자보다 긴 마무리 문장을 덧붙였습니다.'


def test_same_block_edited_far_from_the_selection():
    target = node()
    text = '시작. ' + FAR + '예산은 100원이다.' + TAIL
    value = select(document(paragraph(text, target)), 0, '100원')
    for latest_text in ('새로 쓴 시작. ' + text[4:], text + ' 끝에 더한 문장.', text.replace('시작. ', '')):
        latest = document(paragraph(latest_text, target))
        position = locate(latest, value)
        assert position['state'] == 'same' and position['start']['offset'] == latest_text.index('100원'), latest_text
    for latest_text in (text.replace('예산은', '비용은'), text.replace('이다.', '입니다.'), '새 ' + text + ' 끝.'):
        assert locate(document(paragraph(latest_text, target)), value) == {
            'state': 'changed', 'start': None, 'end': None, 'blockIds': [target]}, latest_text


# (block texts, quoted block, quote, later block texts): the quote is still in the document, at another place.
SWAPPED = {
    'values': (['서울 예산 1000만원, 부산 예산 2000만원'], 0, '1000만원', ['서울 예산 3000만원, 부산 예산 1000만원']),
    'values exchanged': (['서울 예산 1000만원, 부산 예산 2000만원'], 0, '1000만원', ['서울 예산 2000만원, 부산 예산 1000만원']),
    'names exchanged': (['서울 예산 1000만원, 부산 예산 2000만원'], 0, '1000만원', ['부산 예산 1000만원, 서울 예산 2000만원']),
    'names after the values': (['1000만원 서울, 2000만원 부산'], 0, '1000만원', ['1000만원 부산, 3000만원 서울']),
    'appended': (['서울 예산 1000만원'], 0, '1000만원', ['서울 예산 3000만원, 부산 예산 1000만원']),
    'long quote': (['서울: ' + LONG + ' 부산: 없음'], 0, LONG, ['서울: 없음 부산: ' + LONG]),
    'same far context': (['서울은 ' + FAR + '1000만원' + TAIL + ' 부산은 ' + FAR + '2000만원' + TAIL], 0, '1000만원',
                         ['서울은 ' + FAR + '3000만원' + TAIL + ' 부산은 ' + FAR + '1000만원' + TAIL]),
    'same far context, appended': (['서울은 ' + FAR + '1000만원' + TAIL], 0, '1000만원',
                                   ['서울은 ' + FAR + '3000만원' + TAIL + ' 부산은 ' + FAR + '1000만원' + TAIL]),
    'far names exchanged': (['서울은 ' + FAR + '1000만원' + TAIL + ' 부산은 2000만원'], 0, '1000만원',
                            ['부산은 ' + FAR + '1000만원' + TAIL + ' 서울은 2000만원']),
    'whole blocks': (['서울', '예산', '1000만원', '부산', '예산', '2000만원'], 2, '1000만원', ['서울', '예산', '3000만원', '부산', '예산', '1000만원']),
    'row appended': (['서울', '예산', '1000만원'], 2, '1000만원', ['서울', '예산', '3000만원', '부산', '예산', '1000만원']),
    'removed and written elsewhere': (['앞 문단', LONG, '뒤 문단'], 1, LONG, ['앞 문단', '지움', '뒤 문단', LONG]),
    'long block written elsewhere': (['앞 문단', FAR + LONG + TAIL, '뒤 문단'], 1, LONG, ['앞 문단', '지움', '뒤 문단', FAR + LONG + TAIL]),
}


@pytest.mark.parametrize('name', SWAPPED)
def test_the_same_words_at_another_place_are_never_same(name):
    texts, index, quote, later = SWAPPED[name]
    ids = [node() for _ in later]
    value = select(document(*map(paragraph, texts, ids)), index, quote)
    assert locate(document(*map(paragraph, later, ids)), value) == {'state': 'changed', 'start': None, 'end': None, 'blockIds': [ids[index]]}
    # Every id is new, as in a markdown save; also inside a longer document.
    assert locate(document(*map(paragraph, later)), value)['state'] == 'missing'
    around = [['머리말 문단', *part, '맺음말 문단'] for part in (texts, later)]
    value = select(document(*map(paragraph, around[0])), index + 1, quote)
    assert locate(document(*map(paragraph, around[1])), value)['state'] == 'missing'


def test_short_ends_of_a_multi_block_selection_need_their_context():
    ids = [node(), node()]
    doc = document(*map(paragraph, ('서울 1', '월 예산'), ids))
    value = anchor(doc, 0, 3, 1, 1)
    assert quote_of(value) == '1\n월'
    later = ('서울 2, 부산 1', '월 예산')
    assert locate(document(*map(paragraph, later, ids)), value) == {'state': 'changed', 'start': None, 'end': None, 'blockIds': ids}
    assert locate(document(*map(paragraph, later)), value)['state'] == 'missing'
    assert locate(document(paragraph('앞'), *map(paragraph, ('서울 1', '월 예산'), ids)), value)['state'] == 'same'


def test_the_same_words_in_another_block_do_not_replace_a_surviving_block():
    target = node()
    value = select(document(paragraph('앞 문장. ' + LONG, target)), 0, LONG)
    assert locate(document(paragraph('앞 문장.', target), paragraph(LONG)), value)['state'] == 'changed'  # split
    assert locate(document(paragraph('앞 문장. ' + LONG), paragraph('지움', target)), value)['state'] == 'changed'


def test_repeated_text_in_the_block():
    target = node()
    text = '맛있다 ' + FAR + ' 맛있다 ' + TAIL
    second = text.rindex('맛있다')
    value = anchor(document(paragraph(text, target)), 0, second, 0, second + 3)
    assert locate(document(paragraph('앞에 덧붙임. ' + text, target)), value)['start'] == {'blockId': target, 'offset': second + len('앞에 덧붙임. ')}
    assert locate(document(paragraph('맛있다 ' + TAIL, target)), value)['state'] == 'changed'
    twice = (FAR + '맛있다' + TAIL) * 2  # the nearby text is not unique
    assert locate(document(paragraph(twice + '끝', target)), anchor(document(paragraph(twice, target)), 0, len(FAR), 0, len(FAR) + 3))['state'] == 'changed'


def test_edited_deleted_and_replaced_target():
    target, other = node(), node()
    doc = document(paragraph('고칠 문장입니다.', target), paragraph('다른 문단', other))
    value = select(doc, 0, '고칠 문장')
    assert locate(document(paragraph('고친 글입니다.', target), paragraph('다른 문단', other)), value)['blockIds'] == [target]
    assert locate(document(paragraph('고친 글입니다.', target)), value)['state'] == 'changed'
    assert locate(document(paragraph('다른 문단', other)), value) == {'state': 'missing', 'start': None, 'end': None, 'blockIds': []}
    divider = document({'id': target, 'type': 'divider'}, paragraph('다른 문단', other))
    assert locate(divider, value)['state'] == 'changed'


def test_one_character_is_not_matched_by_chance():
    target = node()
    value = select(document(paragraph('나는 그 책을 읽었다', target)), 0, '그')
    assert locate(document(paragraph('어제 그림 한 장', target)), value)['state'] == 'changed'
    assert locate(document(paragraph('어제 그림 한 장')), value)['state'] == 'missing'


def test_multiple_blocks():
    ids = [node() for _ in range(4)]
    texts = ['첫 문단 끝부분', '가운데', '', '마지막 문단']
    doc = document(*[paragraph(text, identity) for text, identity in zip(texts, ids)])
    value = anchor(doc, 0, 5, 3, 3)
    ids.pop(2)  # an empty paragraph is part of the quote, never of blockIds
    assert quote_of(value) == '끝부분\n가운데\n\n마지막'
    moved = edited(doc, lambda blocks: (blocks.insert(0, paragraph('앞')), blocks.append(paragraph('뒤')), blocks[1]['runs'][0].update(marks=['bold'])))
    position = locate(moved, value)
    assert (position['state'], position['blockIds']) == ('same', ids) and text_at(moved, position) == '끝부분\n가운데\n마지막'
    for change, left in ((lambda blocks: blocks[0]['runs'][0].update(text='아주 긴 첫 문단 끝부분'), ids),
                         (lambda blocks: blocks[1]['runs'][0].update(text='바뀜'), ids),
                         (lambda blocks: blocks.insert(1, paragraph('끼어듦')), ids),
                         (lambda blocks: blocks.insert(0, blocks.pop(1)), ids),
                         (lambda blocks: blocks.pop(1), [ids[0], ids[2]])):
        assert locate(edited(doc, change), value) == {'state': 'changed', 'start': None, 'end': None, 'blockIds': left}
    assert locate(document(paragraph('없음')), value)['state'] == 'missing'


# Positions by the stored text ---------------------------------------------------

def test_markdown_resave_finds_unique_text_under_new_ids():
    doc = document(paragraph('머리말'), paragraph('앞부분 ' + LONG + ' 뒷부분'), paragraph('짧음'), paragraph('끝'))
    for value, quote in ((select(doc, 1, LONG), LONG), (select(doc, 1, '하나뿐인'), '하나뿐인'), (select(doc, 2, '짧음'), '짧음'),
                         (select(doc, 2, '짧'), '짧'), (anchor(doc, 1, 4, 3, 1), None)):
        latest = resaved(doc)
        position = locate(latest, value)
        assert position['state'] == 'same' and text_at(latest, position) == (quote or quote_of(value))
        assert not set(position['blockIds']) & {block['id'] for block in doc['blocks']}
    far = document(paragraph('머리말'), paragraph(FAR + LONG + TAIL), paragraph('끝'))
    for old, new in (('머리말', '고친 머리말'), ('끝', '끝맺음')):
        changed = resaved(far, lambda text: text.replace(old, new))
        assert text_at(changed, locate(changed, select(far, 1, LONG))) == LONG
    assert locate(resaved(doc, lambda text: text.replace('하나뿐인', '유일한')), select(doc, 1, LONG))['state'] == 'missing'


def test_unchanged_markdown_resave_keeps_the_order_of_repeated_text():
    doc = document(paragraph(LONG), paragraph('사이'), paragraph(LONG), paragraph('설명: ' + LONG))
    latest = resaved(doc)
    for index in (0, 2, 3):
        assert locate(latest, select(doc, index, LONG))['blockIds'] == [latest['blocks'][index]['id']]
    # One copy less: which one is left cannot be told.
    for texts in ((LONG, '사이', '설명: ' + LONG), ('사이', LONG, '설명: ' + LONG)):
        assert locate(document(*map(paragraph, texts)), select(doc, 0, LONG))['state'] == 'missing'


def test_deleted_target_is_not_replaced_by_a_short_coincidence():
    doc = document(paragraph('서버가 느릴 수 있습니다.'), paragraph('다른 문단'))
    value = select(doc, 0, '있습니다')
    assert locate(document(paragraph('다른 문단'), paragraph('방법이 여러 가지 있습니다.')), value)['state'] == 'missing'


def test_worst_case_position_work_is_bounded():
    import time
    doc = document(*[paragraph('가' * 20000) for _ in range(9)], paragraph(FAR + LONG + TAIL))
    values = [select(doc, 9, LONG)] * 100 + [anchor(doc, 0, 100, 0, 140)] * 100
    latest = document(*[paragraph('가' * 20000) for _ in range(9)], paragraph(FAR + LONG + TAIL), paragraph('끝'))
    began = time.perf_counter()
    where = locator(latest)
    assert [where(value)['state'] for value in values] == ['same'] * 100 + ['missing'] * 100
    assert time.perf_counter() - began < 5


def test_empty_paragraphs_do_not_widen_a_position():
    ids = [node(), node()]
    value = anchor(document(*map(paragraph, ('시작', '끝'), ids)), 0, 0, 1, 1)
    latest = document(paragraph('시작', ids[0]), *[paragraph('') for _ in range(490)], paragraph('끝', ids[1]))
    assert locate(latest, value)['blockIds'] == ids


def test_largest_possible_read_fits_the_client(monkeypatch):
    """Every limit at once: 200 comments over 200 heavy blocks, 50 replies each, text that JSON writes as 6 bytes."""
    from datetime import datetime, timezone
    from fastapi.responses import JSONResponse
    from app import post_comments
    from app.post_blocks import encoded
    links = [[{'text': letter, 'marks': [], 'link': 'https://example.com/' + letter * 1500} for letter in 'abc'] for _ in range(PIECE_LIMIT)]
    doc = document(*[{'id': node(), 'type': 'paragraph', 'runs': runs} for runs in links])
    value = anchor(doc, 0, 0, PIECE_LIMIT - 1, 3)
    now, version = datetime(2026, 12, 22, 1, 2, 3, 456789, tzinfo=timezone.utc), uuid.uuid4()
    count, replies = post_comments.COMMENT_LIMIT, post_comments.REPLY_LIMIT
    size, extra = divmod(post_comments.TEXT_LIMIT - count * len(quote_of(value)), count * (replies + 1))
    assert 0 < size <= post_comments.BODY_LIMIT
    text = '\x01' * size
    rows = [SimpleNamespace(id=uuid.uuid4(), post_id=version, version=10 ** 6, resolved_at=now, resolved_kind='pat', body=text, created_at=now, updated_at=now,
                            version_id=version, resolved_version_id=version, anchor=value) for _ in range(count)]
    answers = {row.id: [SimpleNamespace(id=uuid.uuid4(), author_kind='human', body=text, created_at=now, updated_at=now) for _ in range(replies)] for row in rows}
    metadata = {'title': '😀' * 200, 'description': '😀' * 1000, 'slug': 'a' * 100, 'tags': ['😀' * 50] * 20, 'coverImageId': None, 'documentIds': [node()] * 100, 'materialIds': [node()] * 100}
    head = SimpleNamespace(id=version, number=10 ** 6, payload={**metadata, 'content': doc})
    for name, result in (('owned', SimpleNamespace(id=version, version=10 ** 6, archived=False)), ('head', head)):
        monkeypatch.setattr(post_comments.posts, name, lambda *_, result=result: result)
    monkeypatch.setattr(post_comments, 'ready', lambda store: None)
    monkeypatch.setattr(post_comments, 'comment_rows', lambda store, post: rows)
    monkeypatch.setattr(post_comments, 'replies_of', lambda store, identities: answers)
    db = SimpleNamespace(execute=lambda query: SimpleNamespace(all=lambda: [(version, 10 ** 6)]))
    read = post_comments.read_comments(SimpleNamespace(db=db, graph_lock=lambda: None), post_comments.ReadComments(postId=str(version), state='all'))
    assert len(read['items']) == count and len(read['blocks']) == PIECE_LIMIT and read['items'][0]['position']['state'] == 'same'
    # The blocks may grow to the whole document limit; count what this document leaves unused, and one id key per block.
    unused = 1048576 - len(encoded(doc)) + 2000 * 40
    client = (ROOT / 'client/anxious-research-pat/scripts/pat-client.py').read_text()
    assert 'len(raw) > 8_000_000' in client
    total = len(JSONResponse(read).body) + unused + extra * 6
    print('largest read:', total)
    assert total < 7_900_000, total


# Posts with open comments ------------------------------------------------------------

def test_commented_posts_is_one_statement(monkeypatch):
    from datetime import datetime, timezone
    from sqlalchemy.dialects import postgresql
    from app import post_comments
    monkeypatch.setattr(post_comments, 'ready', lambda store: None)
    now, statements = datetime(2026, 12, 22, tzinfo=timezone.utc), []
    rows = [SimpleNamespace(id=uuid.uuid4(), updated_at=now, version=4, head=uuid.uuid4(), number=2, title='글', latest=now,
                            versions=[{'id': node(), 'number': number, 'openComments': count} for number, count in opened])
            for opened in ([(2, 3), (1, 4)], [(1, 5)], [(2, 1)])]
    db = SimpleNamespace(execute=lambda statement: statements.append(str(statement.compile(dialect=postgresql.dialect()))) or SimpleNamespace(all=lambda: rows))
    page = post_comments.commented_posts(SimpleNamespace(db=db, owner=uuid.uuid4()), post_comments.CommentedPosts(limit=2))
    assert len(statements) == 1 and 'count(*)' in statements[0] and 'JOIN research.post_versions' in statements[0]
    assert 'GROUP BY research.post_comments.post_id, research.post_comments.version_id' in statements[0]
    assert "jsonb_build_object('id', " in statements[0] and '.number DESC)' in statements[0]
    assert [item['id'] for item in page['items']] == [str(row.id) for row in rows[:2]] and page['nextCursor']
    assert page['items'][0] == {'id': str(rows[0].id), 'title': '글', 'version': 4, 'latestVersion': {'id': str(rows[0].head), 'number': 2},
                                'openComments': 3, 'openVersions': rows[0].versions, 'lastCommentAt': '2026-12-22T00:00:00Z'}
    # Open comments left on v1 only: still listed, and told apart from comments on the latest version.
    assert page['items'][1]['openComments'] == 0 and page['items'][1]['openVersions'] == rows[1].versions


# One version at a time (#139) ---------------------------------------------------------

@pytest.fixture
def versions(monkeypatch):
    """A post at v3 with comments on v1 (open, resolved) and v2 (open); read(**arguments) is the agent's read."""
    from datetime import datetime, timezone
    from sqlalchemy.dialects import postgresql
    from app import post_comments
    now, target = datetime(2026, 12, 23, tzinfo=timezone.utc), node()
    ids = {number: uuid.uuid4() for number in (1, 2, 3)}
    first = document(paragraph('처음 문장입니다.', target))
    latest = document(paragraph('처음 문장입니다.', target), paragraph('v3에서 더한 문단'))
    def row(number, body, resolved=False):
        return SimpleNamespace(id=uuid.uuid4(), post_id=uuid.uuid4(), version=1, version_id=ids[number], anchor=select(first, 0, '처음'), body=body,
                               resolved_at=now if resolved else None, resolved_kind='human' if resolved else None, resolved_version_id=None,
                               created_at=now, updated_at=now)
    rows = [row(1, 'v1 열림'), row(1, 'v1 해결됨', True), row(2, 'v2 열림')]
    payload = {'title': 't', 'description': '', 'slug': 's', 'tags': [], 'coverImageId': None, 'documentIds': [], 'content': latest}

    def execute(query):
        parameters = query.compile(dialect=postgresql.dialect()).params
        number = parameters.get('number_1')
        found = [(identity, value) for value, identity in ids.items() if number in (None, value)]
        return SimpleNamespace(all=lambda: found, one_or_none=lambda: found[0] if found else None)

    monkeypatch.setattr(post_comments, 'ready', lambda store: None)
    monkeypatch.setattr(post_comments.posts, 'owned', lambda *_: SimpleNamespace(id=uuid.uuid4(), version=7, archived=False))
    monkeypatch.setattr(post_comments.posts, 'head', lambda *_: SimpleNamespace(id=ids[3], number=3, payload=payload))
    monkeypatch.setattr(post_comments, 'comment_rows', lambda store, post: rows)
    monkeypatch.setattr(post_comments, 'replies_of', lambda store, identities: {identity: [] for identity in identities})
    def read(**arguments):
        store = SimpleNamespace(db=SimpleNamespace(execute=execute), graph_lock=lambda: None)
        return post_comments.read_comments(store, post_comments.ReadComments(postId=node(), **arguments))
    return SimpleNamespace(read=read, ids=ids, target=target)


def test_agent_reads_the_latest_version_unless_told(versions):
    opened = [{'id': str(versions.ids[2]), 'number': 2, 'openComments': 1}, {'id': str(versions.ids[1]), 'number': 1, 'openComments': 1}]
    for arguments in ({}, {'versionNumber': 3}, {'state': 'all'}):
        read = versions.read(**arguments)
        assert read['items'] == [] and read['blocks'] == {} and read['openVersions'] == opened
        assert read['anchorVersion'] == read['latestVersion'] == {'id': str(versions.ids[3]), 'number': 3}


def test_agent_reads_an_older_version_against_the_latest_text(versions):
    read = versions.read(versionNumber=1)
    item, = read['items']
    assert item['body'] == 'v1 열림' and item['anchor']['versionNumber'] == 1
    assert read['anchorVersion'] == {'id': str(versions.ids[1]), 'number': 1} and read['latestVersion']['number'] == 3
    # What a fix needs is about the latest version: the place, the blocks and post.version.
    assert item['position'] == {**item['position'], 'state': 'same', 'versionNumber': 3, 'blockIds': [versions.target]}
    assert list(read['blocks']) == [versions.target] and read['post']['version'] == 7
    assert [value['body'] for value in versions.read(versionNumber=1, state='all')['items']] == ['v1 열림', 'v1 해결됨']
    assert [value['body'] for value in versions.read(versionNumber=2, state='all')['items']] == ['v2 열림']


def test_reads_take_the_owner_lock_before_the_post(monkeypatch):
    """#139 r1: a save between reading the post and its comments mixed two versions."""
    from app import post_comments
    steps = []
    def owned(*_):
        steps.append('post')
        raise LookupError
    monkeypatch.setattr(post_comments, 'ready', lambda store: None)
    monkeypatch.setattr(post_comments.posts, 'owned', owned)
    store = SimpleNamespace(graph_lock=lambda: steps.append('lock'))
    for read in (lambda: post_comments.listing(store, node()),
                 lambda: post_comments.read_comments(store, post_comments.ReadComments(postId=node()))):
        steps.clear()
        with pytest.raises(LookupError): read()
        assert steps == ['lock', 'post']


def test_unknown_or_invalid_version_number(versions):
    from pydantic import ValidationError
    with pytest.raises(ResearchError) as error: versions.read(versionNumber=4)
    assert (error.value.code, error.value.status) == ('not_found', 404)
    for value in (0, -1, 2 ** 31, '1', 1.5, True):
        with pytest.raises(ValidationError): versions.read(versionNumber=value)


# Idempotency without comment text -------------------------------------------------

class DB:
    """Only what Store.mutate uses."""
    def __init__(self): self.rows = {}
    def execute(self, *args): pass
    def flush(self): pass
    def get(self, model, key): return self.rows.get(key)
    def add(self, row): self.rows[(row.owner_id, row.key)] = row


def test_comment_mutations_store_only_a_reference():
    from app.post_comments import reference
    db, key, calls = DB(), str(uuid.uuid4()), []
    store = Store(db, uuid.uuid4())
    result = {'id': str(uuid.uuid4()), 'body': 'SECRET', 'anchor': {'quote': 'SECRET'}, 'replies': [{'body': 'SECRET'}]}
    def action(): calls.append(1); return result
    arguments = dict(reference=reference, replay=lambda stored: {'current': stored['commentId']})
    assert store.mutate(key, 'POST /comments', {'body': 'SECRET'}, action, 201, **arguments) == (result, 201)
    row, = db.rows.values()
    assert row.response == {'commentId': result['id']} and 'SECRET' not in json.dumps([row.response, row.fingerprint])
    assert store.mutate(key, 'POST /comments', {'body': 'SECRET'}, action, 201, **arguments) == ({'current': result['id']}, 201)
    assert calls == [1]
    with pytest.raises(ResearchError) as error:
        store.mutate(key, 'POST /comments', {'body': 'other'}, action, 201, **arguments)
    assert error.value.code == 'idempotency_conflict'
    assert reference({'id': 'x', 'deleted': True}) == {'id': 'x', 'deleted': True}


def test_other_mutations_keep_storing_their_response():
    db, key = DB(), str(uuid.uuid4())
    store = Store(db, uuid.uuid4())
    for _ in range(2): assert store.mutate(key, 'tool:x', {}, lambda: {'a': 1}) == ({'a': 1}, 200)
    assert next(iter(db.rows.values())).response == {'a': 1}


# Inputs, agent wiring and distribution ------------------------------------------------

def test_body_rules():
    from app.post_comments import BODY_LIMIT, clean
    assert clean('  고쳐 주세요\n') == '고쳐 주세요' and len(clean('😀' * BODY_LIMIT)) == BODY_LIMIT
    for value, code, reason in ((' \n', 'validation_error', 'body_blank'), ('가' * (BODY_LIMIT + 1), 'content_limit_exceeded', 'body_too_long')):
        with pytest.raises(ResearchError) as error: clean(value)
        assert error.value.code == code and error.value.details['reason'] == reason


AGENT = ('research_commented_posts', 'research_post_comments', 'research_post_comment_reply', 'research_post_comment_resolve')


def test_agents_read_reply_and_resolve_only():
    from app.research_pats import READS
    from app.research_receipts import MUTATIONS
    from app.research_tools import TOOLS
    assert tuple(name for name in TOOLS if 'comment' in name) == AGENT
    assert set(AGENT[:2]) <= READS and not set(AGENT[:2]) & MUTATIONS
    assert set(AGENT[2:]) <= MUTATIONS and not set(AGENT[2:]) & READS
    client = (ROOT / 'client/anxious-research-pat/scripts/pat-client.py').read_text()
    assert all("'" + name + "'" in client for name in AGENT)
    spec = importlib.util.spec_from_file_location('pat_client', ROOT / 'client/anxious-research-pat/scripts/pat-client.py')
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    assert module.OPERATIONS == set(TOOLS)


def comment_result(**changes):
    now = '2026-12-22T00:00:00Z'
    return {'id': node(), 'postId': node(), 'version': 3, 'state': 'resolved', 'body': 'SECRET', 'createdAt': now, 'updatedAt': now,
            'anchor': {'versionId': node(), 'versionNumber': 1, 'start': {}, 'end': {}, 'quote': 'SECRET'},
            'position': {'state': 'same'}, 'resolved': {'at': now, 'by': 'agent', 'versionId': None, 'versionNumber': None},
            'replies': [{'id': node(), 'author': 'agent', 'body': 'SECRET', 'createdAt': now, 'updatedAt': now}], **changes}


def test_audit_receipt_has_no_comment_text():
    from app.research_receipts import receipt
    from app.version_authors import without_version_authors
    value = comment_result()
    arguments = {'mutationId': node(), 'commentId': value['id'], 'expectedVersion': 2, 'reply': 'SECRET'}
    safe = receipt('research_post_comment_resolve', value, arguments, node())
    assert safe['target'] == {'type': 'post_comment', 'id': value['id'], 'version': 3} and 'SECRET' not in json.dumps(safe)
    read = receipt('research_post_comments', {'items': [value], 'latestVersion': {'id': node(), 'number': 1}}, {'postId': node()}, node())
    assert read['count'] == 1 and 'SECRET' not in json.dumps(read)
    older = {'items': [], 'latestVersion': {'id': node(), 'number': 2}, 'anchorVersion': {'id': node(), 'number': 1}}
    assert receipt('research_post_comments', older, {'postId': node()}, node())['target']['versionId'] == older['anchorVersion']['id']
    assert without_version_authors(value) == value  # the reply label "agent" is not a version author
    # A retry answers with the comment as it is now (here: reopened, reply deleted).
    receipt('research_post_comment_resolve', {**value, 'state': 'open', 'resolved': None, 'replies': []}, arguments, node())
    for broken in ({'id': node()}, {'state': 'gone'}, {'resolved': None}, {'version': 0}):
        with pytest.raises(ResearchError): receipt('research_post_comment_resolve', {**value, **broken}, arguments, node())


def test_author_label_never_names_the_token():
    from app.post_comments import by
    assert (by('pat'), by('human')) == ('agent', 'human')


def test_agent_rules_are_in_both_guides():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.comment_rules import RULES
    from app.pat_distribution import register
    app = FastAPI()
    register(app, SimpleNamespace(base_path='', origin='https://platform.example'), lambda value: value)
    guide = TestClient(app).get('/api/research/llm.md').text
    assert RULES in guide and RULES in (ROOT / 'client/anxious-research-pat/SKILL.md').read_text()
    assert all(name in guide for name in AGENT)


def test_comment_routes_are_private_only():
    from fastapi import FastAPI
    from app.post_comments import register
    app = FastAPI()
    register(app, None, SimpleNamespace(base_path='/view'), None, None)
    routes = {(method, route.path) for route in app.routes if 'comments' in route.path for method in route.methods}
    root = '/view/api/research/posts/{identity}/comments'
    one, answer = root + '/{comment_id}', root + '/{comment_id}/replies/{reply_id}'
    assert routes == {('GET', root), ('POST', root), ('PATCH', one), ('DELETE', one), ('POST', one + '/resolve'), ('POST', one + '/reopen'),
                      ('POST', one + '/replies'), ('PATCH', answer), ('DELETE', answer)}


def test_post_and_public_serializers_do_not_know_comments():
    for name in ('posts', 'post_publications', 'publications', 'agent_saves', 'post_inputs'):
        assert 'comment' not in (ROOT / 'app' / (name + '.py')).read_text().lower(), name


# 0013 -----------------------------------------------------------------------------

def test_0013_is_additive_and_matches_its_contract_and_models():
    from app.post_models import PostComment, PostCommentReply
    from app.schema_contract import normalize
    sql = (ROOT / 'db/research_0013_post_comments.sql').read_text()
    contract = json.loads((ROOT / 'db/research_0013_post_comments_contract.json').read_text())
    code = '\n'.join(line for line in sql.splitlines() if not line.startswith('--'))
    statements = [statement.strip() for statement in code.split(';') if statement.strip()]
    assert all(statement.startswith(("SET LOCAL lock_timeout = '10s'", 'CREATE TABLE research.post_comment', 'CREATE INDEX research_post_comment', 'REVOKE ALL ON research.post_comment',
                                     'GRANT SELECT,INSERT,UPDATE,DELETE ON research.post_comment')) for statement in statements)
    for model in (PostComment, PostCommentReply):
        table = contract[model.__tablename__]
        assert {column.name: column.nullable for column in model.__table__.columns} == {name: value[1] for name, value in table['columns'].items()}
        for name, expression in table['checks'].items():
            body = code.split('CONSTRAINT ' + name + ' CHECK ')[1]
            depth = 0
            for position, character in enumerate(body):
                depth += (character == '(') - (character == ')')
                if depth == 0: break
            assert normalize(body[:position + 1]) == normalize(expression), name
        for name in table['indexes']: assert 'CREATE INDEX ' + name + ' ON research.' + model.__tablename__ in code


def test_0013_chain_serving_restore_and_no_downgrade():
    from app.research_schema_contract import SERVED, since
    path = ROOT / 'research_alembic/versions/0013_post_comments.py'
    spec = importlib.util.spec_from_file_location('m0013', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    assert (module.revision, module.down_revision) == ('0013_post_comments', '0012_remove_chatbot')
    with pytest.raises(RuntimeError): module.downgrade()
    assert SERVED[-1] == '0013_post_comments' and not since('0012_remove_chatbot', '0013_post_comments')
    assert "inputs.append('research_0013_post_comments.sql')" in (ROOT / 'app/restore_research.py').read_text()
    # The restore parser splits on ';': every grant of this file must start its own chunk.
    chunks = [chunk.strip() for chunk in (ROOT / 'db/research_0013_post_comments.sql').read_text().split(';')]
    assert [chunk.split()[0] for chunk in chunks if chunk.startswith(('GRANT ', 'REVOKE '))] == ['REVOKE', 'GRANT']


def test_comments_are_not_ready_before_0013(monkeypatch):
    from app import post_comments, posts
    for marker in ('0011_ui_feedback', '0012_remove_chatbot'):
        monkeypatch.setattr(posts, 'ready', lambda store: marker)
        with pytest.raises(ResearchError) as error: post_comments.ready(None)
        assert (error.value.code, error.value.status) == ('not_ready', 503)
    monkeypatch.setattr(posts, 'ready', lambda store: '0013_post_comments')
    post_comments.ready(None)
