"""Review-owned #141 DB/API gate: repeated image uploads and saves equal to the latest version.

Not run by back (unit tests only); config_tests/test_issue141_storage_dedupe.py covers the pure rules.
"""
import io
import uuid
from concurrent.futures import ThreadPoolExecutor

import pytest
from PIL import Image
from sqlalchemy import text

from app import post_images
from app.research_results import success
from tests.revision import COMMENTS
from tests.test_post_images import delete, picture, upload
from tests.test_post_publications import publish
from tests.test_post_sources import relate
from tests.test_posts import ROOT as POST_DRAFTS, content, make_draft, proposal_content
from tests.test_research import create, headers, identity, material
from tests.test_research_pats import call, issue, pat_client  # noqa: F401 (fixture)
from tests.test_writing import ROOT as DOCUMENT_DRAFTS, make_draft as document_draft

POSTS = '/api/research/posts/'


@pytest.fixture(autouse=True)
def image_disk(tmp_path, monkeypatch):
    monkeypatch.setenv('POST_IMAGE_ROOT', str(tmp_path / 'data'))


def post(client, identity):
    return client.get(POSTS + identity).json()


def post_versions(client, identity):
    return client.get(POSTS + identity + '/versions').json()['items']


def commit(client, auth, draft, root=POST_DRAFTS, status=200, **changes):
    result = client.post(root + '/' + draft['id'] + '/commit',
                         json={'expectedDraftRevision': draft['revision'], **changes}, headers=headers(auth))
    assert result.status_code == status, result.text
    return result.json()


def new_post(client, auth, **changes):
    result = commit(client, auth, make_draft(client, auth, **changes))
    assert result['versionCreated'] is True
    return result['post']


def stored_images(admin):
    with admin.connect() as db:
        return db.execute(text('SELECT count(*), coalesce(sum(size),0) FROM research.post_images WHERE NOT purged')).one()


def files():
    return sorted(path.name for path in post_images.root().iterdir())


# Images -----------------------------------------------------------------------

def test_the_same_file_twice_is_one_image(client, admin):
    _, auth = identity(client, admin)
    first = upload(client, auth)
    before = stored_images(admin)
    second = upload(client, auth)
    assert first.status_code == second.status_code == 201 and first.json() == second.json()
    assert stored_images(admin) == before and before[0] == 1 and files() == [first.json()['id']]
    small = io.BytesIO(); Image.new('RGB', (12, 8), 'red').save(small, format='PNG')
    others = [upload(client, auth, picture(color='blue')), upload(client, auth, small.getvalue()),
              upload(client, auth, picture('JPEG'), 'image/jpeg')]
    assert len({first.json()['id'], *(image.json()['id'] for image in others)}) == 4 == stored_images(admin)[0]


def test_concurrent_uploads_of_one_file_share_one_image(client, admin):
    _, auth = identity(client, admin)
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda _: upload(client, auth), range(4)))
    assert [reply.status_code for reply in replies] == [201] * 4
    assert len({reply.json()['id'] for reply in replies}) == 1 == stored_images(admin)[0] == len(files())


def test_another_owner_gets_another_image(client, admin):
    _, auth = identity(client, admin)
    mine = upload(client, auth).json()
    _, other = identity(client, admin, '222222')
    theirs = upload(client, other).json()
    assert theirs['id'] != mine['id'] and stored_images(admin)[0] == 2
    assert client.get(theirs['url']).status_code == 200 and client.get(mine['url']).status_code == 404


def test_deleted_or_damaged_images_are_stored_again(client, admin):
    _, auth = identity(client, admin)
    first = upload(client, auth).json()
    assert delete(client, auth, first).status_code == 200
    second = upload(client, auth).json()
    assert second['id'] != first['id'] and client.get(second['url']).status_code == 200
    (post_images.root() / second['id']).write_bytes(b'corrupt')
    third = upload(client, auth).json()
    assert third['id'] not in (first['id'], second['id']) and client.get(third['url']).status_code == 200
    assert upload(client, auth).json() == third


def test_a_full_quota_refuses_only_new_images(client, admin, monkeypatch):
    _, auth = identity(client, admin)
    first = upload(client, auth).json()
    monkeypatch.setattr(post_images, 'QUOTA', first['size'])
    assert upload(client, auth).json() == first
    refused = upload(client, auth, picture(color='blue'))
    assert refused.status_code == 413 and refused.json()['error']['code'] == 'storage_quota_exceeded'


def test_a_reused_image_stays_protected_while_any_post_uses_it(client, admin):
    _, auth = identity(client, admin)
    new_post(client, auth, coverImageId=upload(client, auth).json()['id'])
    again = upload(client, auth).json()
    assert delete(client, auth, again).status_code == 409


# Posts on screen ----------------------------------------------------------------

def test_an_unchanged_post_draft_closes_without_a_version(client, admin):
    _, auth = identity(client, admin)
    image = upload(client, auth).json()
    saved = new_post(client, auth, coverImageId=image['id'], content='본문\n\n둘째')
    before = post(client, saved['id'])
    # Edited, then put back; the cover is uploaded again and the editor made new block ids.
    draft = make_draft(client, auth, before, title='고침')
    back = content(coverImageId=upload(client, auth).json()['id'])
    from app.post_block_markdown import convert
    back['content'] = convert('본문\n\n둘째', 'other ids')[0]
    assert back['content'] != before['latestVersion']['content']
    draft = client.put(POST_DRAFTS + '/' + draft['id'], json={'expectedDraftRevision': 1, **back}, headers=headers(auth)).json()
    key, body = str(uuid.uuid4()), {'expectedDraftRevision': draft['revision'], 'expectedVersion': before['version']}
    url = POST_DRAFTS + '/' + draft['id'] + '/commit'
    result = client.post(url, json=body, headers=headers(auth, key))
    assert result.status_code == 200, result.text
    value = result.json()
    assert value['versionCreated'] is False and value['post'] == before == post(client, saved['id'])
    assert (value['draft']['state'], value['draft']['postId']) == ('committed', saved['id'])
    assert client.get(POSTS + saved['id'] + '/draft').json() == {'draft': None}
    assert len(post_versions(client, saved['id'])) == 1
    assert client.post(url, json=body, headers=headers(auth, key)).json() == value
    # The editor stays open: a new draft starts at once, and one changed tag is a new version.
    changed = commit(client, auth, make_draft(client, auth, before, content=before['latestVersion']['content'],
                                              coverImageId=image['id'], tags=['one', 'two']), expectedVersion=before['version'])
    assert changed['versionCreated'] is True and changed['post']['latestVersion']['number'] == 2


@pytest.mark.parametrize('changes', [{'title': '다른 제목'}, {'description': '다른 설명'}, {'tags': []}, {'content': '# Other'}])
def test_one_changed_field_makes_a_version(client, admin, changes):
    _, auth = identity(client, admin)
    saved = new_post(client, auth)
    result = commit(client, auth, make_draft(client, auth, saved, **changes), expectedVersion=1)
    assert result['versionCreated'] is True and len(post_versions(client, saved['id'])) == 2


def test_only_the_latest_version_is_compared_and_a_stale_base_still_conflicts(client, admin):
    _, auth = identity(client, admin)
    latest = new_post(client, auth, content='하나')
    for number, words in ((2, '둘'), (3, '셋'), (4, '하나')):
        result = commit(client, auth, make_draft(client, auth, latest, content=words), expectedVersion=latest['version'])
        latest = result['post']
        assert result['versionCreated'] is True and latest['latestVersion']['number'] == number
    # A draft started on v4 whose content someone else saved as v5 meanwhile.
    draft = make_draft(client, auth, latest, content='다섯')
    from sqlalchemy.orm import Session
    from app import posts
    from app.research import Store
    with Session(admin) as db, db.begin():
        owner = db.execute(text('SELECT owner_id FROM research.posts WHERE id=:id'), {'id': latest['id']}).scalar_one()
        store = Store(db, owner); store.graph_lock()
        _, created = posts.save_version(store, content(content='다섯'), posts.owned(store, latest['id']))
        assert created
    now = post(client, latest['id'])
    for body, reason in (({'expectedVersion': latest['version']}, 'post_version'), ({'expectedVersion': now['version']}, 'base_changed')):
        assert commit(client, auth, draft, status=409, **body)['error']['details']['reason'] == reason
    resolved = commit(client, auth, draft, expectedVersion=now['version'], resolvedBaseVersionId=now['latestVersion']['id'])
    assert resolved['versionCreated'] is False and resolved['post'] == now and resolved['draft']['state'] == 'committed'


def test_a_new_relation_counts_only_when_it_changes_the_sources(client, admin):
    _, auth = identity(client, admin)
    doc, source = create(client, auth, 'documents'), create(client, auth)
    saved = new_post(client, auth, documentIds=[doc['id']], materialIds=[source['id']])
    assert saved['latestVersion']['materialSources'][0]['documentIds'] == []
    relate(client, auth, doc, source)
    same = commit(client, auth, make_draft(client, auth, saved, documentIds=[doc['id']], materialIds=[source['id']]), expectedVersion=1)
    assert same['versionCreated'] is False
    relate(client, auth, doc, create(client, auth, title='Second'))
    more = commit(client, auth, make_draft(client, auth, saved, documentIds=[doc['id']]), expectedVersion=1)
    assert more['versionCreated'] is True and len(more['post']['latestVersion']['materialIds']) == 2


def test_an_unchanged_save_keeps_the_publication_current(client, admin):
    _, auth = identity(client, admin)
    saved = new_post(client, auth)
    publish(client, auth, saved)
    before = post(client, saved['id'])
    result = commit(client, auth, make_draft(client, auth, before), expectedVersion=before['version'])
    assert result['versionCreated'] is False and result['post'] == before and before['publication']


@pytest.mark.skipif(not COMMENTS, reason='comments need 0013')
def test_comments_stay_on_the_latest_version_after_an_unchanged_save(client, admin):
    _, auth = identity(client, admin)
    saved = new_post(client, auth, content='댓글을 다는 문장')
    block = saved['latestVersion']['content']['blocks'][0]['id']
    made = client.post(POSTS + saved['id'] + '/comments', headers=headers(auth), json={
        'versionId': saved['latestVersion']['id'], 'start': {'blockId': block, 'offset': 0},
        'end': {'blockId': block, 'offset': 3}, 'quote': '댓글을', 'body': '확인'})
    assert made.status_code == 201, made.text
    commit(client, auth, make_draft(client, auth, saved, content='댓글을 다는 문장'), expectedVersion=1)
    listed = client.get(POSTS + saved['id'] + '/comments').json()
    assert listed['latestVersion']['id'] == saved['latestVersion']['id'] == listed['items'][0]['anchor']['versionId']


# Documents and materials on screen ------------------------------------------------

def test_unchanged_document_and_material_saves_keep_the_item(client, admin):
    _, auth = identity(client, admin)
    doc = create(client, auth, 'documents', summary='한 줄')
    result = commit(client, auth, document_draft(client, auth, doc), root=DOCUMENT_DRAFTS, expectedVersion=1)
    url = '/api/research/documents/' + doc['id']
    assert result['versionCreated'] is False and result['document'] == doc == client.get(url).json()
    assert (result['draft']['state'], result['draft']['documentId']) == ('committed', doc['id'])
    changed = commit(client, auth, document_draft(client, auth, doc), root=DOCUMENT_DRAFTS, expectedVersion=1, summary='두 줄')
    assert changed['versionCreated'] is True and changed['document']['latestVersion']['number'] == 2

    source = create(client, auth, summary='요약', bibliography={'type': 'book', 'issued': {'date-parts': [[2024, 5]]}})
    url = '/api/research/materials/' + source['id']
    def save(status=200, **changes):
        reply = client.patch(url, json={**material(), 'expectedVersion': 1, **changes}, headers=headers(auth))
        assert reply.status_code == status, reply.text
        return reply.json()
    assert save(collectedAt='2026-10-07T10:02:03+09:00') == {**source, 'versionCreated': False}
    assert client.get(url).json() == source and len(client.get(url + '/versions').json()['items']) == 1
    assert save(contentKind='full')['versionCreated'] is True
    save(409)  # the same content as v1, on a stale version
    assert save(expectedVersion=2)['latestVersion']['number'] == 3  # back to v1's content


# Agent saves -------------------------------------------------------------------------

def test_agent_saves_follow_the_same_rule(pat_client, admin):
    client = pat_client
    _, auth = identity(client, admin)
    token = issue(client, auth)['token']
    def save(name, args, status=200):
        args = {**args, 'mutationId': str(uuid.uuid4())}
        reply = call(client, token, name, args)
        assert reply.status_code == status, reply.text
        if status == 200:
            assert success(name, reply.json(), args)
            assert call(client, token, name, args).json() == reply.json()
        return reply.json()

    first = save('research_post_save', proposal_content(content='같은 문단\n\n같은 문단'))
    assert first['versionCreated'] is True
    target = {'postId': first['id'], 'expectedVersion': 1}
    before = post(client, first['id'])
    # Markdown makes new block ids each time; a patch may also put back what is there.
    blocks = first['latestVersion']['content']['blocks']
    patch = {'format': 'post-block-patch', 'operations': [{'op': 'replace', 'id': blocks[0]['id'], 'block': blocks[0]}]}
    for args in (proposal_content(content='같은 문단\n\n같은 문단'), {**proposal_content(), 'contentInput': patch}):
        same = save('research_post_save', {**args, **target})
        assert same['versionCreated'] is False and same['formatChanges'] == []
        assert same['saved']['versionId'] == first['latestVersion']['id']
    assert post(client, first['id']) == before and len(post_versions(client, first['id'])) == 1
    titled = save('research_post_save', {**proposal_content(content='같은 문단\n\n같은 문단', title='새 제목'), **target})
    assert titled['versionCreated'] is True and titled['version'] == 2
    save('research_post_save', {**proposal_content(content='같은 문단\n\n같은 문단'), **target}, 409)

    for save_name, update_name, body in (('research_document_save', 'research_document_update', {'title': 'Doc', 'content': 'Body'}),
                                         ('research_material_save', 'research_material_update', material())):
        item = save(save_name, body)
        same = save(update_name, {**body, 'id': item['id'], 'expectedVersion': 1})
        assert item['versionCreated'] is True and same['versionCreated'] is False
        assert (same['version'], same['updatedAt'], same['latestVersion']) == (1, item['updatedAt'], item['latestVersion'])
        more = save(update_name, {**body, 'content': 'More', 'id': item['id'], 'expectedVersion': 1})
        assert more['versionCreated'] is True and more['version'] == more['latestVersion']['number'] == 2
