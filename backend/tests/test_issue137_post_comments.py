"""Review-owned #137 DB/API gate: comments on saved post versions, their agent operations and 0013.

Not run by back (unit tests only); config_tests/test_issue137_comments.py covers the pure position rules.
"""
import json
import os
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.migrate import migrate
from tests.revision import COMMENTS
from tests.test_post_publications import publish
from tests.test_posts import commit, make_draft
from tests.test_research import headers, identity
from tests.test_research_pats import call, issue, pat_client  # noqa: F401 (fixture)

POSTS = '/api/research/posts/'
SECRET = 'PRIVATE-COMMENT-TEXT'
needs_comments = pytest.mark.skipif(not COMMENTS, reason='comments need 0013')


def node():
    return str(uuid.uuid4())


def paragraph(value, identity=None):
    return {'id': identity or node(), 'type': 'paragraph', 'runs': [{'text': value, 'marks': []}]}


def document(*blocks):
    return {'format': 'post-blocks', 'version': 1, 'blocks': list(blocks)}


def saved_post(client, auth, *blocks):
    return commit(client, auth, make_draft(client, auth, content=document(*blocks)))


def comment_body(post, quote, body=SECRET, block=0):
    target = post['latestVersion']['content']['blocks'][block]
    start = target['runs'][0]['text'].index(quote)
    return {'versionId': post['latestVersion']['id'], 'start': {'blockId': target['id'], 'offset': start},
            'end': {'blockId': target['id'], 'offset': start + len(quote)}, 'quote': quote, 'body': body}


def path(post, *rest):
    return '/'.join([POSTS + post['id'] + '/comments', *rest])


def comment(client, auth, post, quote, **changes):
    result = client.post(path(post), json=comment_body(post, quote, **changes), headers=headers(auth))
    assert result.status_code == 201, result.text
    return result.json()


def send(client, auth, method, url, body, status=200, key=None):
    result = client.request(method, url, json=body, headers=headers(auth, key))
    assert result.status_code == status, result.text
    return result.json()


def reason(value):
    return value['error']['details']['reason']


def current(client, post):
    return client.get(POSTS + post['id']).json()


def stored_text(admin):
    """Everything the comment feature may write, as one string."""
    with admin.connect() as db:
        return json.dumps([[dict(row._mapping) for row in db.execute(text('SELECT * FROM research.' + table))]
                           for table in ('post_comments', 'post_comment_replies', 'idempotency', 'pat_audit')], default=str, ensure_ascii=False)


@needs_comments
def test_human_lifecycle_and_versions(client, admin):
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('고칠 😀 문장입니다.'), paragraph('둘째'))
    made = comment(client, auth, post, '😀 문장')
    assert (made['state'], made['version'], made['resolved'], made['replies']) == ('open', 1, None, [])
    assert made['anchor']['versionNumber'] == 1 and made['position']['state'] == 'same'
    assert made['position']['start'] == made['anchor']['start'] and made['position']['blockIds'] == [made['anchor']['start']['blockId']]
    one = path(post, made['id'])
    assert reason(send(client, auth, 'PATCH', one, {'expectedVersion': 9, 'body': 'x'}, 409)) == 'comment_version'
    value = send(client, auth, 'PATCH', one, {'expectedVersion': 1, 'body': ' 고쳐 주세요 '})
    assert (value['body'], value['version']) == ('고쳐 주세요', 2)
    value = send(client, auth, 'POST', one + '/replies', {'body': '첫 답글'}, 201)
    first = value['replies'][0]
    assert (first['author'], first['body'], value['version']) == ('human', '첫 답글', 3)
    value = send(client, auth, 'PATCH', one + '/replies/' + first['id'], {'expectedVersion': 3, 'body': '고친 답글'})
    assert value['replies'][0]['body'] == '고친 답글'
    assert reason(send(client, auth, 'POST', one + '/reopen', {'expectedVersion': 4}, 409)) == 'comment_state'
    value = send(client, auth, 'POST', one + '/resolve', {'expectedVersion': 4})
    assert (value['state'], value['resolved']['by'], value['resolved']['versionId']) == ('resolved', 'human', None)
    refused = send(client, auth, 'POST', one + '/resolve', {'expectedVersion': 5}, 409)
    assert reason(refused) == 'comment_state' and refused['error']['details']['current']['id'] == made['id']
    value = send(client, auth, 'POST', one + '/reopen', {'expectedVersion': 5})
    assert (value['state'], value['resolved'], value['version']) == ('open', None, 6)
    value = send(client, auth, 'DELETE', one + '/replies/' + first['id'], {'expectedVersion': 6})
    assert value['replies'] == [] and client.get(path(post)).json()['items'] == [value]
    assert send(client, auth, 'DELETE', one, {'expectedVersion': 7}) == {'id': made['id'], 'deleted': True}
    assert client.get(path(post)).json() == {'latestVersion': {'id': post['latestVersion']['id'], 'number': 1}, 'items': []}
    assert current(client, post) == post  # the post row and its version did not change at all


@needs_comments
def test_comments_never_conflict_with_draft_save_or_publish(client, admin):
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('첫 문장입니다.'))
    draft = make_draft(client, auth, post, content=document(*post['latestVersion']['content']['blocks'], paragraph('추가')))
    made = comment(client, auth, post, '첫 문장')
    send(client, auth, 'POST', path(post, made['id'], 'resolve'), {'expectedVersion': 1})
    post = commit(client, auth, draft, expectedVersion=1)
    shown = client.get(POSTS + post['id'] + '/publication-preview').json()
    send(client, auth, 'POST', path(post, made['id'], 'reopen'), {'expectedVersion': 2})
    send(client, auth, 'POST', POSTS + post['id'] + '/publications',
         {key: shown[key] for key in ('expectedVersion', 'versionId', 'previewToken')}, 201)
    item, = client.get(path(post)).json()['items']
    assert item['position']['versionNumber'] == 2 and item['position']['state'] == 'same' and item['anchor']['versionNumber'] == 1


@needs_comments
def test_unpublished_published_and_withdrawn_posts_and_no_public_trace(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, paragraph('발행 전에도 후에도 같은 문장입니다.'))
    slug = post['latestVersion']['slug']

    def check(count):
        assert len(client.get(path(post)).json()['items']) == count
        read = call(client, token, 'research_post_comments', {'postId': post['id']})
        assert read.status_code == 200 and len(read.json()['items']) == count, read.text
        for url in ('/api/public/posts', '/api/public/posts/' + slug, '/api/public/posts/' + slug + '/related', '/api/public/post-tags',
                    POSTS + post['id'], POSTS + post['id'] + '/versions', POSTS + post['id'] + '/publication-preview', '/api/research/posts'):
            body = client.get(url).text
            assert SECRET not in body and 'comment' not in body.lower().replace('commenter', ''), url
        with admin.connect() as db:
            assert db.execute(text("SELECT count(*) FROM research.post_publications WHERE snapshot::text LIKE '%' || :secret || '%'"),
                              {'secret': SECRET}).scalar_one() == 0

    comment(client, auth, post, '발행 전'); check(1)
    publish(client, auth, current(client, post))
    comment(client, auth, post, '후에도'); check(2)
    send(client, auth, 'DELETE', POSTS + post['id'] + '/publication', {'expectedVersion': current(client, post)['version']})
    comment(client, auth, post, '같은 문장'); check(3)


@needs_comments
def test_position_after_saves_markdown_resave_and_restore(client, admin):
    _, auth = identity(client, admin)
    kept = '문서에 하나뿐인 긴 원문 문장입니다.'
    post = saved_post(client, auth, paragraph(kept), paragraph('같은 문장이 반복됩니다'), paragraph('같은 문장이 반복됩니다'))
    original = post['latestVersion']['content']
    only, repeated = comment(client, auth, post, kept), comment(client, auth, post, '같은 문장이 반복됩니다', block=1)

    def positions(content):
        latest = current(client, post)
        commit(client, auth, make_draft(client, auth, latest, content=content), expectedVersion=latest['version'])
        items = {item['id']: item['position'] for item in client.get(path(post)).json()['items']}
        return items[only['id']], items[repeated['id']]

    first, second = original['blocks'][0], original['blocks'][1]
    moved = positions(document(paragraph('새 문단'), second, original['blocks'][2], first))
    assert [value['state'] for value in moved] == ['same', 'same'] and moved[0]['blockIds'] == [first['id']]
    changed = positions(document(paragraph('고친 글', first['id']), second))
    assert changed[0] == {**changed[0], 'state': 'changed', 'start': None, 'end': None, 'blockIds': [first['id']]}
    assert positions(document(second))[0]['state'] == 'missing'
    resaved = positions('\n\n'.join([kept, '같은 문장이 반복됩니다', '같은 문장이 반복됩니다']))  # every id is new
    assert [value['state'] for value in resaved] == ['same', 'same'] and resaved[0]['blockIds'] != [first['id']]
    edited = positions('\n\n'.join(['같은 문장이 반복됩니다', '새 문단', kept]))
    assert [value['state'] for value in edited] == ['missing', 'missing']
    assert [value['state'] for value in positions(original)] == ['same', 'same']
    item = client.get(path(post)).json()['items'][0]
    assert item['anchor'] == only['anchor']  # the original version and quote are always there
    late = {**comment_body(post, '하나뿐인'), 'body': '이전 버전에 단 댓글'}
    assert send(client, auth, 'POST', path(post), late, 201)['anchor']['versionNumber'] == 1


@needs_comments
def test_refusals_limits_and_archived_posts(client, admin):
    from app.post_comments import REPLY_LIMIT
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('위치 확인 문장 ' + '가' * 6000))
    good = comment_body(post, '위치 확인')
    for change, expected in (({'quote': '다른 원문'}, 'quote_mismatch'), ({'start': {'blockId': node(), 'offset': 0}}, 'anchor_not_found'),
                             ({'body': '  '}, 'body_blank'), ({'body': '가' * 2001}, 'body_too_long'),
                             ({'end': {**good['end'], 'offset': 5500}, 'quote': '가' * 5001}, 'quote_too_long')):
        assert reason(send(client, auth, 'POST', path(post), {**good, **change}, 422)) == expected
    send(client, auth, 'POST', path(post), {**good, 'versionId': node()}, 404)
    send(client, auth, 'POST', path(post), {**good, 'extra': 1}, 422)
    send(client, auth, 'POST', path(post), {**good, 'body': 'rpat1.' + node() + '.' + 'a' * 43}, 422)
    made = comment(client, auth, post, '위치 확인')
    for _ in range(REPLY_LIMIT): send(client, auth, 'POST', path(post, made['id'], 'replies'), {'body': '답'}, 201)
    assert reason(send(client, auth, 'POST', path(post, made['id'], 'replies'), {'body': '답'}, 422)) == 'reply_limit'
    version = client.get(path(post)).json()['items'][0]['version']
    send(client, auth, 'DELETE', POSTS + post['id'], {'expectedVersion': 1})
    assert len(client.get(path(post)).json()['items']) == 1
    for method, url, body in (('POST', path(post), good), ('PATCH', path(post, made['id']), {'expectedVersion': version, 'body': 'x'}),
                              ('POST', path(post, made['id'], 'resolve'), {'expectedVersion': version}),
                              ('POST', path(post, made['id'], 'replies'), {'body': 'x'}),
                              ('DELETE', path(post, made['id']), {'expectedVersion': version})):
        assert reason(send(client, auth, method, url, body, 409)) == 'archived'


@needs_comments
def test_comment_and_text_limits(client, admin):
    from app.post_comments import COMMENT_LIMIT, TEXT_LIMIT
    owner, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('상한 확인 문장'))
    made = comment(client, auth, post, '상한 확인')
    copy = ("INSERT INTO research.post_comments(owner_id,post_id,version_id,anchor,body) SELECT owner_id,post_id,version_id,anchor,"
            "repeat('가',:size) FROM research.post_comments WHERE id=:id")
    with admin.begin() as db:
        for _ in range(COMMENT_LIMIT - 1): db.execute(text(copy), {'id': made['id'], 'size': 2000})
    refused = send(client, auth, 'POST', path(post), comment_body(post, '상한'), 422)
    assert reason(refused) == 'comment_limit' and refused['error']['details']['limit'] == COMMENT_LIMIT
    with admin.begin() as db:
        db.execute(text("INSERT INTO research.post_comment_replies(comment_id,author_kind,body) SELECT c.id,'human',repeat('가',2000) "
                        "FROM research.post_comments c, generate_series(1,3) WHERE c.owner_id=:owner"), {'owner': owner})
    refused = send(client, auth, 'POST', path(post, made['id'], 'replies'), {'body': 'x' * 2000}, 422)
    assert reason(refused) == 'text_limit' and refused['error']['details']['limit'] == TEXT_LIMIT


@needs_comments
def test_only_the_owner_and_their_pat(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('내 글의 문장'))
    made = comment(client, auth, post, '내 글')
    client.cookies.clear()
    assert client.get(path(post)).status_code == 401
    assert client.post(path(post), json=comment_body(post, '문장'), headers=headers(auth)).status_code == 401
    _, other = identity(client, admin, number='222222')
    token = issue(client, other)['token']
    assert client.get(path(post)).status_code == 404
    for method, url, body in (('POST', path(post), comment_body(post, '문장')), ('PATCH', path(post, made['id']), {'expectedVersion': 1, 'body': 'x'}),
                              ('POST', path(post, made['id'], 'replies'), {'body': 'x'}), ('DELETE', path(post, made['id']), {'expectedVersion': 1})):
        send(client, other, method, url, body, 404)
    # The comment of someone else through a post of my own.
    mine = saved_post(client, other, paragraph('다른 사람의 글'))
    send(client, other, 'POST', path(mine, made['id'], 'resolve'), {'expectedVersion': 1}, 404)
    assert call(client, token, 'research_post_comments', {'postId': post['id']}).status_code == 404
    assert call(client, token, 'research_commented_posts', {}).json()['items'] == []
    for name, extra in (('reply', {'body': 'x'}), ('resolve', {'expectedVersion': 1})):
        assert call(client, token, 'research_post_comment_' + name, {'mutationId': node(), 'commentId': made['id'], **extra}).status_code == 404
    client.cookies.clear()
    identity(client, admin, number='333333', role='commenter')
    assert client.get(path(post)).status_code == 403


@needs_comments
def test_agent_finds_reads_patches_replies_and_resolves(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    credential = issue(client, auth, name='SECRET-TOKEN-NAME')
    token = credential['token']
    post = saved_post(client, auth, paragraph('고칠 문장입니다.'), paragraph('그대로 둘 문장'))
    saved_post(client, auth, paragraph('댓글이 없는 글'))
    made = comment(client, auth, post, '고칠 문장')
    found, = call(client, token, 'research_commented_posts', {}).json()['items']
    assert (found['id'], found['openComments'], found['version']) == (post['id'], 1, 1)
    read = call(client, token, 'research_post_comments', {'postId': post['id']}).json()
    item, = read['items']
    target, = item['position']['blockIds']
    meta = read['post']
    block = {**read['blocks'][target], 'runs': [{'text': '고친 문장입니다.', 'marks': []}]}
    save = {key: meta[key] for key in ('title', 'description', 'slug', 'tags', 'coverImageId', 'documentIds', 'materialIds')}
    saved = call(client, token, 'research_post_save', {**save, 'postId': meta['id'], 'expectedVersion': meta['version'], 'mutationId': node(),
                 'contentInput': {'format': 'post-block-patch', 'operations': [{'op': 'replace', 'id': target, 'block': block}]}})
    assert saved.status_code == 200, saved.text
    replied = call(client, token, 'research_post_comment_reply', {'mutationId': node(), 'commentId': made['id'], 'body': '확인했습니다'}).json()
    stale = call(client, token, 'research_post_comment_resolve', {'mutationId': node(), 'commentId': made['id'], 'expectedVersion': 1})
    assert stale.status_code == 409 and reason(stale.json()) == 'comment_version'
    arguments = {'mutationId': node(), 'commentId': made['id'], 'expectedVersion': replied['version'],
                 'versionId': saved.json()['latestVersion']['id'], 'reply': SECRET + ' 고쳤습니다'}
    unknown = call(client, token, 'research_post_comment_resolve', {**arguments, 'mutationId': node(), 'versionId': node()})
    assert unknown.status_code == 404
    done = call(client, token, 'research_post_comment_resolve', arguments)
    assert done.status_code == 200, done.text
    value = done.json()
    assert value['version'] == replied['version'] + 1 and [reply['author'] for reply in value['replies']] == ['agent', 'agent']
    assert (value['resolved']['by'], value['resolved']['versionNumber'], value['position']['state']) == ('agent', 2, 'changed')
    shown = client.get(path(post)).text
    assert 'SECRET-TOKEN-NAME' not in shown and credential['credential']['id'] not in shown
    read = {'postId': post['id'], 'versionNumber': 1}
    assert call(client, token, 'research_post_comments', read).json()['items'] == []
    assert len(call(client, token, 'research_post_comments', {**read, 'state': 'all'}).json()['items']) == 1
    assert call(client, token, 'research_post_comments', {'postId': post['id'], 'state': 'all'}).json()['items'] == []
    assert call(client, token, 'research_commented_posts', {}).json()['items'] == []
    one = path(post, made['id'])
    agent_reply = value['replies'][0]['id']
    refused = send(client, auth, 'PATCH', one + '/replies/' + agent_reply, {'expectedVersion': value['version'], 'body': 'x'}, 422)
    assert reason(refused) == 'agent_reply_not_editable'
    reopened = send(client, auth, 'POST', one + '/reopen', {'expectedVersion': value['version']})
    assert reopened['state'] == 'open'
    # An identical retry does nothing and shows the comment as it is now.
    retry = call(client, token, 'research_post_comment_resolve', arguments)
    assert retry.status_code == 200 and retry.json() == reopened
    with admin.connect() as db:
        audit = db.execute(text("SELECT operation,status,summary FROM research.pat_audit WHERE operation LIKE 'research_%comment%'")).all()
    assert any(row.summary.get('target') == {'type': 'post_comment', 'id': made['id'], 'version': value['version']} for row in audit)
    assert SECRET not in json.dumps([dict(row._mapping) for row in audit]) and '고칠 문장' not in json.dumps([row.summary for row in audit], ensure_ascii=False)
    for name in ('research_post_comment_create', 'research_post_comment_delete', 'research_post_comment_reopen'):
        assert call(client, token, name, {}).status_code == 403


@needs_comments
def test_comments_stay_on_the_version_they_were_made_on(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, paragraph('첫 버전의 문장입니다.'))
    first, second = comment(client, auth, post, '첫 버전'), comment(client, auth, post, '문장')
    send(client, auth, 'POST', path(post, second['id'], 'replies'), {'body': '답글'}, 201)
    send(client, auth, 'POST', path(post, second['id'], 'resolve'), {'expectedVersion': 2})

    def read(**arguments):
        result = call(client, token, 'research_post_comments', {'postId': post['id'], **arguments})
        assert result.status_code == 200, result.text
        return result.json()

    def listed():
        return [(item['latestVersion']['number'], item['openComments'], [(entry['number'], entry['openComments']) for entry in item['openVersions']])
                for item in call(client, token, 'research_commented_posts', {}).json()['items']]

    assert listed() == [(1, 1, [(1, 1)])] and [item['id'] for item in read()['items']] == [first['id']]
    # The same content saved again (a title change) is a new version without comments.
    latest = commit(client, auth, make_draft(client, auth, post, content=post['latestVersion']['content'], title='제목만 고침'), expectedVersion=1)
    assert listed() == [(2, 0, [(1, 1)])]
    default = read(state='all')
    assert default['items'] == [] and default['anchorVersion'] == default['latestVersion'] == {'id': latest['latestVersion']['id'], 'number': 2}
    assert default['openVersions'] == [{'id': post['latestVersion']['id'], 'number': 1, 'openComments': 1}]
    older = read(versionNumber=1, state='all')
    assert [item['id'] for item in older['items']] == [first['id'], second['id']]
    assert older['anchorVersion']['number'] == 1 and older['items'][0]['position']['versionNumber'] == 2 and older['blocks']
    # The owner still gets every version's comments, each on its own version, with replies and state.
    everything = client.get(path(post)).json()
    assert [(item['anchor']['versionNumber'], item['state'], len(item['replies'])) for item in everything['items']] == [(1, 'open', 0), (1, 'resolved', 1)]
    # Writes on v1 after v2: a new comment, a reply, resolve and reopen.
    late, on_latest = comment(client, auth, post, '버전의', body='늦은 댓글'), comment(client, auth, latest, '첫 버전')
    send(client, auth, 'POST', path(post, first['id'], 'replies'), {'body': 'v2 뒤의 답글'}, 201)
    assert listed() == [(2, 1, [(2, 1), (1, 2)])]
    assert [item['id'] for item in read()['items']] == [on_latest['id']]
    assert [item['id'] for item in read(versionNumber=1)['items']] == [first['id'], late['id']]
    send(client, auth, 'POST', path(post, first['id'], 'resolve'), {'expectedVersion': 2})
    assert listed() == [(2, 1, [(2, 1), (1, 1)])]
    send(client, auth, 'POST', path(post, first['id'], 'reopen'), {'expectedVersion': 3})
    assert listed() == [(2, 1, [(2, 1), (1, 2)])]
    assert call(client, token, 'research_post_comments', {'postId': post['id'], 'versionNumber': 3}).status_code == 404
    assert call(client, token, 'research_post_comments', {'postId': post['id'], 'versionNumber': 0}).status_code == 422
    # The audit row of one read of v1, made while v2 is the latest, names v1.
    audited = text("SELECT id::text,summary->'target'->>'versionId' FROM research.pat_audit WHERE operation='research_post_comments' AND status='succeeded'")
    with admin.connect() as db: before = dict(db.execute(audited).all())
    assert read(versionNumber=1)['latestVersion']['number'] == 2
    with admin.connect() as db: after = dict(db.execute(audited).all())
    assert [target for identity, target in after.items() if identity not in before] == [post['latestVersion']['id']]


@needs_comments
@pytest.mark.parametrize('reader', ['default', 'explicit', 'human'])
@pytest.mark.parametrize('late', [1, 2])
def test_a_save_during_a_read_does_not_mix_versions(pat_client, admin, reader, late):
    """#139 r1: pause a read right after it loaded the latest version; v2 and a comment on v1 or v2 are saved meanwhile."""
    import threading
    import time
    from sqlalchemy import event
    from sqlalchemy.engine import Engine
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, paragraph('읽는 중에 바뀌는 글입니다.'))
    first = comment(client, auth, post, '읽는 중')
    draft = make_draft(client, auth, post, content=post['latestVersion']['content'], title='v2')
    paused, resume = threading.Event(), threading.Event()

    def pause(connection, cursor, statement, parameters, context, many):
        if paused.is_set() or 'FROM research.post_versions' not in statement or 'post_versions.payload' not in statement: return
        paused.set()
        resume.wait(10)

    def read():
        if reader == 'human': return client.get(path(post))
        return call(client, token, 'research_post_comments', {'postId': post['id'], **({'versionNumber': 2} if reader == 'explicit' else {})})

    def save():
        latest = commit(client, auth, draft, expectedVersion=1)
        return comment(client, auth, post if late == 1 else latest, '바뀌는 글')

    def blocked():
        with admin.connect() as db:
            return db.execute(text("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted")).scalar_one() > 0

    event.listen(Engine, 'after_cursor_execute', pause)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            try:
                reading = pool.submit(read)
                assert paused.wait(5)
                saving = pool.submit(save)
                end = time.monotonic() + 5
                while not saving.done() and not blocked():
                    assert time.monotonic() < end, 'the save neither finished nor waits for the read'
                    time.sleep(0.02)
            finally: resume.set()
            result, added = reading.result(15), saving.result(15)
    finally: event.remove(Engine, 'after_cursor_execute', pause)
    if reader == 'explicit':
        assert result.status_code == 404, result.text  # v2 did not exist when this read began
    else:
        value = result.json()
        assert result.status_code == 200 and value['latestVersion']['number'] == 1, result.text
        assert [item['id'] for item in value['items']] == [first['id']]
        if reader == 'default': assert [(entry['number'], entry['openComments']) for entry in value['openVersions']] == [(1, 1)]
    # Read again: v2 is the latest and the added comment is on its own version only.
    value = call(client, token, 'research_post_comments', {'postId': post['id']}).json()
    assert value['latestVersion']['number'] == 2 and [item['id'] for item in value['items']] == ([added['id']] if late == 2 else [])
    assert [item['id'] for item in client.get(path(post)).json()['items']] == [first['id'], added['id']]


@needs_comments
def test_agent_finishes_the_comments_of_v1_over_several_saves(pat_client, admin):
    """The agent's own first save leaves the remaining comments on an older version; it handles them all."""
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, *[paragraph(str(index) + '번 문장은 고칠 곳입니다.') for index in range(3)])
    made = [comment(client, auth, post, str(index) + '번 문장', block=index) for index in range(3)]
    for index, expected in enumerate(made):
        read = call(client, token, 'research_post_comments', {'postId': post['id'], 'versionNumber': 1}).json()
        assert [item['id'] for item in read['items']] == [item['id'] for item in made[index:]]
        assert read['latestVersion']['number'] == index + 1 and read['anchorVersion']['number'] == 1
        item, meta = read['items'][0], read['post']
        assert item['id'] == expected['id'] and item['position']['state'] == 'same'
        target, = item['position']['blockIds']
        block = {**read['blocks'][target], 'runs': [{'text': str(index) + '번 고친 문장', 'marks': []}]}
        saved = call(client, token, 'research_post_save', {
            **{key: meta[key] for key in ('title', 'description', 'slug', 'tags', 'coverImageId', 'documentIds', 'materialIds')},
            'postId': meta['id'], 'expectedVersion': meta['version'], 'mutationId': node(),
            'contentInput': {'format': 'post-block-patch', 'operations': [{'op': 'replace', 'id': target, 'block': block}]}})
        assert saved.status_code == 200, saved.text
        done = call(client, token, 'research_post_comment_resolve', {'mutationId': node(), 'commentId': item['id'], 'expectedVersion': item['version'],
                    'versionId': saved.json()['latestVersion']['id'], 'reply': '고쳤습니다'})
        assert done.status_code == 200, done.text
        assert (done.json()['anchor']['versionNumber'], done.json()['resolved']['versionNumber']) == (1, index + 2)
    assert call(client, token, 'research_commented_posts', {}).json()['items'] == []
    items = client.get(path(post)).json()['items']
    assert [(item['anchor']['versionNumber'], item['state'], len(item['replies'])) for item in items] == [(1, 'resolved', 1)] * 3
    texts = [block['runs'][0]['text'] for block in current(client, post)['latestVersion']['content']['blocks']]
    assert texts == [str(index) + '번 고친 문장' for index in range(3)]


@needs_comments
def test_the_quote_at_another_place_is_not_same(client, admin):
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('서울 예산 1000만원, 부산 예산 2000만원'))
    comment(client, auth, post, '1000만원')
    target = post['latestVersion']['content']['blocks'][0]['id']
    later = '서울 예산 3000만원, 부산 예산 1000만원'
    # New ids alone are the same content (#141), so the second save also adds a paragraph.
    for content, state in ((document(paragraph(later, target)), 'changed'), (later + '\n\n새 문단', 'missing')):
        latest = current(client, post)
        commit(client, auth, make_draft(client, auth, latest, content=content), expectedVersion=latest['version'])
        assert client.get(path(post)).json()['items'][0]['position']['state'] == state


@needs_comments
def test_commented_posts_while_the_last_comment_is_resolved(pat_client, admin):
    """#137 r1: resolving between the page and its counts answered 500."""
    from sqlalchemy import event
    from sqlalchemy.engine import Engine
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, paragraph('동시에 읽고 해결할 문장'))
    comment(client, auth, post, '동시에')
    resolved = []

    def resolve_now(connection, cursor, statement, parameters, context, many):
        if resolved or 'FROM research.post_comments' not in statement: return
        resolved.append(statement)
        with admin.begin() as db:
            db.execute(text("UPDATE research.post_comments SET resolved_at=now(),resolved_kind='human',version=version+1"))

    event.listen(Engine, 'after_cursor_execute', resolve_now)
    try: read = call(client, token, 'research_commented_posts', {})
    finally: event.remove(Engine, 'after_cursor_execute', resolve_now)
    assert len(resolved) == 1 and read.status_code == 200, read.text
    assert [(item['id'], item['openComments']) for item in read.json()['items']] == [(post['id'], 1)]
    assert call(client, token, 'research_commented_posts', {}).json()['items'] == []


@needs_comments
def test_deleted_text_is_gone_everywhere_and_retries(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    post = saved_post(client, auth, paragraph('원문 QUOTED-PART 끝'))
    keys = [node() for _ in range(3)]
    body = comment_body(post, 'QUOTED-PART')
    made = send(client, auth, 'POST', path(post), body, 201, keys[0])
    one = path(post, made['id'])
    send(client, auth, 'POST', one + '/replies', {'body': SECRET + ' human'}, 201, keys[1])
    agent = {'mutationId': node(), 'commentId': made['id'], 'body': SECRET + ' agent'}
    value = call(client, token, 'research_post_comment_reply', agent).json()
    # A retry of an earlier write returns the comment as it is now and runs nothing.
    assert send(client, auth, 'POST', path(post), body, 201, keys[0]) == value
    human = next(reply for reply in value['replies'] if reply['author'] == 'human')
    value = send(client, auth, 'DELETE', one + '/replies/' + human['id'], {'expectedVersion': 3})
    assert SECRET + ' human' not in stored_text(admin)
    assert send(client, auth, 'POST', one + '/replies', {'body': SECRET + ' human'}, 201, keys[1]) == value  # not added again
    assert send(client, auth, 'DELETE', one, {'expectedVersion': 4}, key=keys[2]) == {'id': made['id'], 'deleted': True}
    assert SECRET not in stored_text(admin)
    with admin.connect() as db:  # the post's own save records still hold the post text
        kept = dict(db.execute(text('SELECT key::text,response FROM research.idempotency WHERE key::text = ANY(:keys)'),
                               {'keys': [*keys, agent['mutationId']]}).all())
    reference = {'commentId': made['id']}
    assert kept == {keys[0]: reference, keys[1]: reference, agent['mutationId']: reference, keys[2]: {'id': made['id'], 'deleted': True}}
    assert send(client, auth, 'DELETE', one, {'expectedVersion': 4}, key=keys[2]) == {'id': made['id'], 'deleted': True}
    send(client, auth, 'POST', path(post), body, 404, keys[0])
    assert call(client, token, 'research_post_comment_reply', agent).status_code == 404
    assert client.get(path(post)).json()['items'] == []
    assert send(client, auth, 'POST', path(post), {**body, 'body': 'other'}, 409, keys[0])['error']['code'] == 'idempotency_conflict'


@needs_comments
def test_concurrent_resolve_has_one_winner(client, admin):
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('동시에 해결할 문장'))
    made = comment(client, auth, post, '동시에')
    cookie = 'anxious_session=' + client.cookies.get('anxious_session')
    def attempt(_):
        return client.post(path(post, made['id'], 'resolve'), json={'expectedVersion': 1}, headers={**headers(auth), 'Cookie': cookie}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(attempt, range(2))) == [200, 409]


def test_comments_answer_503_before_0013_and_posts_still_work(client, admin):
    if COMMENTS: pytest.skip('runs with TEST_RESEARCH_REVISION=0012_remove_chatbot')
    _, auth = identity(client, admin)
    post = saved_post(client, auth, paragraph('아직 댓글 schema가 없는 DB'))
    assert client.get(path(post)).status_code == 503 and current(client, post)['id'] == post['id']


def test_0013_on_a_populated_0012_database_and_restore(admin, monkeypatch):
    from app import post_comments
    from app.post_block_markdown import convert
    from app.posts import CreateDraft, commit_draft, create_draft
    from app.research import Store
    from app.research_schema_contract import validate_research
    from app.restore_research import restore_candidate
    from app.writing import DraftCommit
    database = 'restore_comments_' + uuid.uuid4().hex
    url = make_url(os.environ['ADMIN_DATABASE_URL']).set(database=database)
    engine = create_engine(url, hide_parameters=True)
    tables = ('posts', 'post_versions', 'post_drafts', 'post_publications', 'idempotency')

    def rows(*names):
        with engine.connect() as db:
            return {name: sorted(str(tuple(row)) for row in db.execute(text('SELECT * FROM research.' + name))) for name in names}

    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
        control.execute(text('CREATE DATABASE ' + database))
    try:
        monkeypatch.setenv('ADMIN_DATABASE_URL', url.render_as_string(hide_password=False))
        migrate('0012_remove_chatbot')
        with Session(engine) as db, db.begin():
            owner = db.execute(text("INSERT INTO auth.accounts(github_id,login,is_approved,role) VALUES('137137','comments',true,'editor') RETURNING id")).scalar_one()
            store = Store(db, owner)
            body = dict(title='Kept', content=convert('Kept sentence', 'fixture')[0], description='', slug='', tags=[], coverImageId=None, documentIds=[])
            post = commit_draft(store, create_draft(store, CreateDraft(**body))['id'], DraftCommit(expectedDraftRevision=1))['post']
        before = rows(*tables)
        migrate('0013_post_comments')
        assert rows(*tables) == before
        with Session(engine) as db, db.begin():
            store = Store(db, owner)
            made = post_comments.create(store, post['id'], post_comments.CreateComment(**comment_body(post, 'Kept')))
            post_comments.reply(store, made['id'], post_comments.CommentText(body='Kept reply'))
        with engine.connect() as db: assert validate_research(db) == '0013_post_comments'
        kept = rows('post_comments', 'post_comment_replies')
        with engine.begin() as db:
            db.execute(text('REVOKE ALL ON research.post_comments,research.post_comment_replies FROM anxious_api'))
        with engine.connect() as db, pytest.raises(RuntimeError): validate_research(db)
        assert restore_candidate(url.render_as_string(hide_password=False), os.environ['API_DATABASE_PASSWORD'], database) == '0013_post_comments'
        with engine.connect() as db: assert validate_research(db) == '0013_post_comments'
        assert rows('post_comments', 'post_comment_replies') == kept
        migrate('0012_remove_chatbot')  # never lowers the marker
        with engine.connect() as db: assert validate_research(db) == '0013_post_comments'
    finally:
        engine.dispose()
        with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as control:
            control.execute(text('DROP DATABASE ' + database + ' WITH (FORCE)'))
