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
        assert text_at(doc, position) == case['quote'], case['name']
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


def test_same_block_edited_around_the_selection():
    target = node()
    doc = document(paragraph('가격은 100원이다.', target))
    value = select(doc, 0, '100원')
    latest = document(paragraph('이 가격은 대략 100원이다. 끝.', target))
    position = locate(latest, value)
    assert position['state'] == 'same' and text_at(latest, position) == '100원' and position['start']['offset'] == 9


def test_repeated_text_in_the_block_follows_its_context_or_is_changed():
    target = node()
    doc = document(paragraph('사과는 빨갛고 맛있다. 그리고 배는 노랗고 맛있다.', target))
    text = pieces(doc)[0][1]
    second = text.rindex('맛있다')
    value = anchor(doc, 0, second, 0, second + 3)
    # The first one goes away: one "맛있다" is left, but which one it is cannot be told from the quote alone.
    assert locate(document(paragraph('배도 맛있다', target)), value) == {
        'state': 'changed', 'start': None, 'end': None, 'blockIds': [target]}
    far = '가나다라마바사아자차카타파하' * 3
    doc = document(paragraph('맛있다 ' + far + ' 맛있다 ' + far + '끝', target))
    text = pieces(doc)[0][1]
    second = text.rindex('맛있다')
    value = anchor(doc, 0, second, 0, second + 3)
    latest = document(paragraph('앞에 덧붙임. ' + text, target))
    assert locate(latest, value)['start'] == {'blockId': target, 'offset': second + len('앞에 덧붙임. ')}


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
    assert quote_of(value) == '끝부분\n가운데\n\n마지막'
    longer = edited(doc, lambda blocks: (blocks[0]['runs'][0].update(text='아주 긴 첫 문단 끝부분'), blocks.append(paragraph('뒤'))))
    position = locate(longer, value)
    assert position['state'] == 'same' and position['blockIds'] == ids and text_at(longer, position) == quote_of(value)
    for change, left in ((lambda blocks: blocks[1]['runs'][0].update(text='바뀜'), ids),
                         (lambda blocks: blocks.insert(1, paragraph('끼어듦')), ids),
                         (lambda blocks: blocks.insert(0, blocks.pop(1)), ids),
                         (lambda blocks: blocks.pop(1), [ids[0], *ids[2:]])):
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
    changed = resaved(doc, lambda text: text.replace('앞부분', '새로 쓴 앞부분').replace('끝', '끝맺음'))
    assert text_at(changed, locate(changed, select(doc, 1, LONG))) == LONG
    assert locate(resaved(doc, lambda text: text.replace('하나뿐인', '유일한')), select(doc, 1, LONG))['state'] == 'missing'


def test_markdown_resave_with_repeated_text_is_missing_unless_context_decides():
    doc = document(paragraph(LONG), paragraph('사이'), paragraph(LONG), paragraph('설명: ' + LONG))
    for index in (0, 2):
        assert locate(resaved(doc), select(doc, index, LONG))['state'] == 'missing'
    latest = resaved(doc)
    position = locate(latest, select(doc, 3, LONG))  # the only one after "설명: "
    assert position['blockIds'] == [latest['blocks'][3]['id']] and position['start']['offset'] == 4
    # One of two copies is left: it may be the other one.
    alone = document(paragraph('사이'), paragraph(LONG))
    assert locate(alone, select(document(paragraph(LONG), paragraph('사이'), paragraph('앞 ' + LONG)), 2, LONG))['state'] == 'missing'


def test_deleted_target_is_not_replaced_by_a_short_coincidence():
    doc = document(paragraph('서버가 느릴 수 있습니다.'), paragraph('다른 문단'))
    value = select(doc, 0, '있습니다')
    assert locate(document(paragraph('다른 문단'), paragraph('방법이 여러 가지 있습니다.')), value)['state'] == 'missing'


def test_split_paragraph_moves_the_selection_to_the_new_block():
    first, second = node(), node()
    doc = document(paragraph('앞 문장. ' + LONG, first))
    latest = document(paragraph('앞 문장.', first), paragraph(LONG, second))
    assert locate(latest, select(doc, 0, LONG))['blockIds'] == [second]


def test_worst_case_position_work_is_bounded():
    import time
    doc = document(*[paragraph('가' * 20000) for _ in range(9)], paragraph('나' * 40))
    value = anchor(doc, 0, 100, 0, 140)
    latest = document(*[paragraph('가' * 19999) for _ in range(9)])
    began = time.perf_counter()
    for _ in range(200): assert locate(latest, value)['state'] == 'missing'
    assert time.perf_counter() - began < 5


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
