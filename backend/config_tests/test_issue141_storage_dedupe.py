"""#141 pure boundaries: which saves repeat the latest version, and which uploads repeat an image.

The DB/HTTP side (locks, counts, drafts, comments) is backend/tests/test_issue141_storage_dedupe.py.
"""
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import io
from types import SimpleNamespace
from uuid import uuid4

from PIL import Image
import pytest

from app import post_images, posts, writing
from app.agent_saves import SavePost, save_post
from app.post_block_markdown import convert
from app.post_blocks import canonicalize, nodes, without_ids
from app.research import DocumentChange, MaterialChange, ResearchError, Store
from app.research_results import success
from config_tests.research_result_fixtures import relation_result, save_result

MARKDOWN = '# 제목\n\n문단\n\n- 하나\n- 둘\n\n| a | b |\n|---|---|\n| 1 | 2 |'


def uid():
    return str(uuid4())


def stored(**changes):
    """A stored post payload, as save_version writes it."""
    value = {'title': 'Post', 'description': 'Summary', 'slug': 'post-1', 'tags': ['one', 'two'], 'coverImageId': None,
             'documentIds': [uid(), uid()], 'materialIds': [uid()], 'materialSources': [], 'conversionWarnings': [],
             'content': convert(MARKDOWN, 'v1')[0], **changes}
    return value


# Posts ----------------------------------------------------------------------

def test_a_markdown_save_of_the_same_text_is_the_same_content():
    first, again = convert(MARKDOWN, 'v1')[0], convert(MARKDOWN, 'another mutation')[0]
    assert {node['id'] for node in nodes(first)}.isdisjoint(node['id'] for node in nodes(again))
    before = deepcopy(first)
    assert without_ids(first) == without_ids(again) and first == before
    assert "'id'" not in repr(without_ids(first))


def test_server_derived_values_never_make_a_version():
    head = stored()
    value = {**deepcopy(head), 'content': convert(MARKDOWN, 'v2')[0], 'slug': '', 'textProjection': 'derived',
             'conversionWarnings': [{'code': 'code_language_downgraded'}],
             'materialSources': [{'materialId': head['materialIds'][0], 'documentIds': head['documentIds']}]}
    assert posts.same_content(head, value)
    # A human draft has no conversionWarnings; versions from before #31 have no material fields.
    value.pop('conversionWarnings')
    assert posts.same_content(head, value)
    old = {key: item for key, item in head.items() if key not in ('materialIds', 'materialSources', 'conversionWarnings')}
    assert posts.same_content(old, {**value, 'materialIds': []}) and not posts.same_content(old, value)


@pytest.mark.parametrize('change', [
    lambda v: v.update(title='Post '), lambda v: v.update(description=''), lambda v: v.update(coverImageId=uid()),
    lambda v: v.update(tags=['one']), lambda v: v.update(tags=['two', 'one']),
    lambda v: v['documentIds'].reverse(), lambda v: v.update(documentIds=[]),
    lambda v: v.update(materialIds=[]), lambda v: v['materialIds'].append(uid()),
    lambda v: v['content']['blocks'].reverse(), lambda v: v['content']['blocks'].pop(),
    lambda v: v['content']['blocks'][0].update(level=2),
    lambda v: v['content']['blocks'][1].update(align='center'),
    lambda v: v['content']['blocks'][1]['runs'][0].update(marks=['bold']),
    lambda v: v['content']['blocks'][1]['runs'][0].update(link='https://example.com'),
    lambda v: v['content']['blocks'][2]['items'][1]['blocks'][0]['runs'][0].update(text='셋'),
    lambda v: v['content']['blocks'][3]['rows'][1]['cells'][0].update(background='#FFFFFF'),
])
def test_any_change_the_user_makes_is_a_new_version(change):
    head = stored(); value = deepcopy(head)
    assert posts.same_content(head, value)
    change(value)
    value['content'] = canonicalize(value['content'])
    assert not posts.same_content(head, value)


def post_store(monkeypatch, head):
    """save_version over fakes: validation keeps the value, nothing may reach the session."""
    monkeypatch.setattr(posts, 'validate_content', lambda store, value, commit=False: value.setdefault('materialIds', []) and [])
    monkeypatch.setattr(posts, 'head', lambda store, post: SimpleNamespace(id=uuid4(), payload=head))
    added = []
    store = SimpleNamespace(added=added, author=SimpleNamespace(columns=lambda: {}),
                            db=SimpleNamespace(add=added.append, flush=lambda: None))
    before = datetime(2026, 12, 24, tzinfo=timezone.utc)
    return store, SimpleNamespace(id=uuid4(), slug='post-1', version=5, content_number=3, updated_at=before)


def test_save_version_leaves_the_post_alone_when_nothing_changed(monkeypatch):
    head = stored()
    store, post = post_store(monkeypatch, head)
    before = vars(post).copy()
    assert posts.save_version(store, deepcopy(head), post) == (post, False)
    assert vars(post) == before and not store.added
    saved, created = posts.save_version(store, {**deepcopy(head), 'tags': ['one']}, post)
    assert saved is post and created is True
    assert (post.version, post.content_number, len(store.added)) == (6, 4, 1) and post.updated_at > before['updated_at']


def test_the_checks_of_a_save_come_before_the_comparison(monkeypatch):
    head = stored()
    store, post = post_store(monkeypatch, head)
    def refuse(*args, **kwargs): raise ResearchError('validation_error', 'archived reference', 422)
    monkeypatch.setattr(posts, 'validate_content', refuse)
    monkeypatch.setattr(posts, 'same_content', lambda *args: pytest.fail('Compared before the checks'))
    with pytest.raises(ResearchError):
        posts.save_version(store, deepcopy(head), post)


@pytest.mark.parametrize('created', [True, False])
def test_agent_post_result_says_whether_a_version_was_made(monkeypatch, created):
    post = SimpleNamespace(id=uuid4(), version=3)
    base = convert('같은 문단\n\n같은 문단', 'v1')[0]
    version = {'id': uid(), 'number': 2, 'title': 'Post'}
    monkeypatch.setattr(posts, 'ready', lambda store: None)
    monkeypatch.setattr(posts, 'owned', lambda *args, **kwargs: post)
    monkeypatch.setattr(posts, 'head', lambda *args: SimpleNamespace(payload={'content': base}))
    monkeypatch.setattr(posts, 'save_version', lambda *args: (post, created))
    monkeypatch.setattr(posts, 'post_value', lambda *args: {'id': str(post.id), 'version': 3, 'latestVersion': version})
    body = SavePost.model_validate({'title': 'Post', 'description': '', 'tags': [], 'coverImageId': None, 'documentIds': [],
        'postId': str(post.id), 'expectedVersion': 3, 'mutationId': uid(),
        'contentInput': {'format': 'markdown', 'text': '같은 문단\n\n같은 문단'}})
    result = save_post(SimpleNamespace(owner=uuid4(), graph_lock=lambda: None), body)
    assert result['versionCreated'] is created and result['saved']['versionId'] == version['id']
    # Repeated paragraphs with new ids are 'ambiguous' to format_changes; without a version there are no changes.
    assert bool(result['formatChanges']) is created and 'versionCreated' not in result['saved']


# Materials and documents ------------------------------------------------------

MATERIAL = {'title': 'Source', 'content': 'Body', 'sourceUrl': 'https://example.com/a',
            'collectedAt': '2026-12-24T01:02:03Z', 'contentKind': 'excerpt'}


def item_store(monkeypatch, kind='material'):
    latest = SimpleNamespace(title='Source', content='Body', summary='한 줄', source_url=None, collected_at=None,
                             content_kind=None, bibliography=None)
    if kind == 'material':
        latest.source_url, latest.content_kind = MATERIAL['sourceUrl'], 'excerpt'
        latest.collected_at = datetime(2026, 12, 24, 1, 2, 3, tzinfo=timezone.utc)
        latest.bibliography = {'type': 'book', 'issued': {'date-parts': [[2024, 5]]}}
    row = SimpleNamespace(id=uuid4(), kind=kind, version=4, content_number=2, updated_at=latest.collected_at)
    added = []
    store = Store(SimpleNamespace(add=added.append, flush=lambda: None), uuid4())
    monkeypatch.setattr(store, 'graph_lock', lambda: None)
    monkeypatch.setattr(store, 'owned_item', lambda *args, **kwargs: row)
    monkeypatch.setattr(store, 'latest_version', lambda item: latest)
    monkeypatch.setattr(store, 'serialize_item', lambda item: {'version': item.version})
    return store, row, added


@pytest.mark.parametrize('sent', [
    {}, {'summary': ' 한 줄 '}, {'title': ' Source '}, {'collectedAt': '2026-12-24T10:02:03+09:00'},
    {'collectedAt': '2026-12-24T01:02:03.000+00:00'},
    {'bibliography': {'issued': {'date-parts': [[2024, 5]]}, 'type': 'book'}},
])
def test_an_equal_material_save_keeps_the_item(monkeypatch, sent):
    store, row, added = item_store(monkeypatch)
    before = vars(row).copy()
    result = store.change_item(row.id, 'material', MaterialChange(**{**MATERIAL, **sent}, expectedVersion=4))
    assert result == {'version': 4, 'versionCreated': False} and vars(row) == before and not added


@pytest.mark.parametrize('sent', [
    {'title': 'Other'}, {'content': 'Body\n'}, {'summary': None}, {'summary': '두 줄'}, {'bibliography': None},
    {'bibliography': {'type': 'book'}}, {'sourceUrl': 'https://example.com/b'}, {'contentKind': 'full'},
    {'collectedAt': '2026-12-24T01:02:04Z'},
])
def test_any_changed_material_field_appends_a_version(monkeypatch, sent):
    store, row, added = item_store(monkeypatch)
    result = store.change_item(row.id, 'material', MaterialChange(**{**MATERIAL, **sent}, expectedVersion=4))
    assert result == {'version': 5, 'versionCreated': True} and row.content_number == 3
    assert len(added) == 1 and added[0].number == 3


def test_an_equal_document_save_keeps_the_item_but_not_a_stale_one(monkeypatch):
    store, row, added = item_store(monkeypatch, 'document')
    body = {'title': 'Source', 'content': 'Body'}
    assert store.change_item(row.id, 'document', DocumentChange(**body, expectedVersion=4))['versionCreated'] is False
    with pytest.raises(ResearchError) as error:
        store.change_item(row.id, 'document', DocumentChange(**body, expectedVersion=3))
    assert error.value.status == 409 and not added


@pytest.mark.parametrize('created', [True, False])
def test_document_commit_closes_the_draft_either_way(monkeypatch, created):
    item, latest = SimpleNamespace(id=uuid4(), version=4), SimpleNamespace(id=uuid4())
    now = datetime(2026, 12, 24, tzinfo=timezone.utc)
    draft = SimpleNamespace(id=uuid4(), document_id=item.id, revision=2, state='active', title='Source', content='Body',
                            base_document_version=4, base_version_id=latest.id, updated_at=now)
    monkeypatch.setattr(writing, 'ready', lambda store: None)
    monkeypatch.setattr(writing, 'draft', lambda *args: draft)
    monkeypatch.setattr(writing, 'active_document', lambda *args: item)
    monkeypatch.setattr(writing, 'head', lambda *args: latest)
    store = SimpleNamespace(graph_lock=lambda: None, db=SimpleNamespace(flush=lambda: None),
                            change_item=lambda *args: {'id': str(item.id), 'versionCreated': created})
    result = writing.commit_draft(store, draft.id, writing.DraftCommit(expectedDraftRevision=2, expectedVersion=4))
    assert result['versionCreated'] is created and result['document'] == {'id': str(item.id)}
    assert (result['draft']['state'], result['draft']['documentId']) == ('committed', str(item.id))


# Agent result check -----------------------------------------------------------

def unchanged(kind, args):
    """The result of a save that added nothing: the item is still at the expected version."""
    result = save_result(kind, {**args, 'expectedVersion': args['expectedVersion'] - 1})
    return {**result, 'versionCreated': False}


@pytest.mark.parametrize('name,kind,args', [
    ('research_document_update', 'document', {'id': uid(), 'title': 'Same', 'content': 'Body'}),
    ('research_material_update', 'material', {'id': uid(), **MATERIAL}),
    ('research_post_save', 'post', {'postId': uid(), 'title': 'Same', 'description': '', 'tags': [], 'coverImageId': None,
                                    'documentIds': [], 'materialIds': [], 'contentInput': {'format': 'markdown', 'text': 'Body'}}),
])
def test_an_unchanged_save_is_a_success_only_at_the_expected_version(name, kind, args):
    args = {**args, 'expectedVersion': 3, 'mutationId': uid()}
    result = unchanged(kind, args)
    assert success(name, result, args) and success(name, result)
    grown = save_result(kind, args)  # version 4
    assert success(name, grown, args) and success(name, {**grown, 'versionCreated': True}, args)
    # The flag and the version must agree, and it is a boolean.
    for wrong in ({**result, 'versionCreated': True}, {**grown, 'versionCreated': False}, {**result, 'versionCreated': 0},
                  {key: item for key, item in result.items() if key != 'versionCreated'}):
        assert not success(name, wrong, args)


def test_a_new_item_always_has_a_version_and_an_unchanged_post_has_no_changes():
    args = {'title': 'New', 'content': 'Body', 'mutationId': uid()}
    result = save_result('document', args)
    assert success('research_document_save', {**result, 'versionCreated': True}, args)
    assert not success('research_document_save', {**result, 'versionCreated': False}, args)
    post = {'postId': uid(), 'expectedVersion': 3, 'title': 'Same', 'description': '', 'tags': [], 'coverImageId': None,
            'documentIds': [], 'materialIds': [], 'contentInput': {'format': 'markdown', 'text': 'Body'}, 'mutationId': uid()}
    claimed = {**unchanged('post', post), 'formatChanges': [{'kind': 'added'}]}
    assert not success('research_post_save', claimed, post)


def test_a_relation_update_or_archive_always_raises_the_version():
    """Review r1: the flag is not part of these results and must not excuse a version that stayed."""
    edited = {'id': uid(), 'expectedVersion': 1, 'kind': 'supports', 'description': 'updated', 'mutationId': uid()}
    archive = {'type': 'document', 'id': uid(), 'expectedVersion': 1, 'mutationId': uid()}
    for name, args, grown in (('research_relation_update', edited, relation_result(edited, update=True)),
                              ('research_archive', archive, {'id': archive['id'], 'version': 2, 'archived': True})):
        assert grown['version'] == 2 and success(name, grown, args)
        for extra in ({}, {'versionCreated': False}, {'versionCreated': 'invalid'}):
            assert not success(name, {**grown, 'version': 1, **extra}, args)


# Images -----------------------------------------------------------------------

def picture(color='red', size=(12, 9), format='PNG', **options):
    stream = io.BytesIO(); Image.new('RGB', size, color).save(stream, format=format, **options)
    return stream.getvalue()


class Images:
    """The owner's rows; the filter itself runs on PostgreSQL in the DB test, here only its columns are checked."""
    def __init__(self):
        self.rows, self.quota_checks = [], 0
    def scalars(self, statement):
        where = str(statement.whereclause)
        for column in ('owner_id', 'sha256', 'mime_type', 'deleted'): assert 'post_images.' + column in where
        values = set(map(str, statement.compile().params.values()))
        return SimpleNamespace(all=lambda: [row for row in self.rows if {row.sha256, row.mime_type, str(row.owner_id)} <= values])
    def scalar(self, statement):
        self.quota_checks += 1
        return sum(row.size for row in self.rows)
    def add(self, row):
        row.created_at = datetime(2026, 12, 24, tzinfo=timezone.utc); self.rows.append(row)
    def flush(self): pass


@pytest.fixture
def images(tmp_path, monkeypatch):
    monkeypatch.setenv('POST_IMAGE_ROOT', str(tmp_path / 'data'))
    monkeypatch.setattr(posts, 'ready', lambda store: None)
    locked = []
    store = SimpleNamespace(owner=uuid4(), db=Images(), graph_lock=lambda: locked.append(True))
    def upload(data, mime='image/png'):
        locked.clear()
        result = post_images.upload(store, data, mime, '')
        assert locked
        return result
    return SimpleNamespace(store=store, upload=upload, files=lambda: sorted(path.name for path in (tmp_path / 'data').iterdir()))


def test_the_same_pixels_return_the_same_image_even_when_the_quota_is_full(images, monkeypatch):
    first = images.upload(picture())
    monkeypatch.setattr(post_images, 'QUOTA', first['size'])
    # Another encoding of the same pixels: the original file differs, the stored form does not.
    other = picture(compress_level=0)
    assert other != picture() and images.upload(other) == first == images.upload(picture())
    assert images.files() == [first['id']] and len(images.store.db.rows) == 1 and images.store.db.quota_checks == 1
    with pytest.raises(ResearchError) as error: images.upload(picture('blue'))
    assert error.value.code == 'storage_quota_exceeded'


def test_other_pixels_sizes_and_formats_are_other_images(images):
    found = [images.upload(picture()), images.upload(picture('blue')), images.upload(picture(size=(12, 10))),
             images.upload(picture(format='JPEG'), 'image/jpeg')]
    assert len({image['id'] for image in found}) == 4 == len(images.files())


@pytest.mark.parametrize('damage', [lambda path: path.unlink(), lambda path: path.write_bytes(b'corrupt'),
                                    lambda path: (path.unlink(), path.symlink_to('/etc/passwd'))])
def test_an_unreadable_image_is_not_reused_but_a_readable_copy_is(images, damage):
    first = images.upload(picture())
    damage(post_images.root() / first['id'])
    second = images.upload(picture())
    assert second['id'] != first['id']
    row = images.store.db.rows[1]
    assert hashlib.sha256(post_images.read_bytes(row)).hexdigest() == row.sha256
    assert images.upload(picture()) == second


def test_agents_are_told_what_an_unchanged_save_means():
    from pathlib import Path
    from app import pat_distribution
    from app.research_tools import TOOLS
    skill = (Path(__file__).resolve().parents[1] / 'client/anxious-research-pat/SKILL.md').read_text()
    assert 'versionCreated' in skill and 'versionCreated' in Path(pat_distribution.__file__).read_text()
    for name in ('research_post_save', 'research_document_update', 'research_material_update'):
        assert 'versionCreated false' in TOOLS[name][1]
