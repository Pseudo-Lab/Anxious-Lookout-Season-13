"""Review-owned Docker/PostgreSQL gate (#124 B1b): agent-save guarantees on the PAT path.

Each test restates, through `/api/research/agent/v1/{op}` with an `rpat1.` bearer, a guarantee that a
chatbot-harness test (HeldRunner turn + research_api_fixture) proved. The original is named in each
docstring; B2 deletes the originals with the chatbot. Not run by back (unit tests only).
"""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import time
from threading import Event
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.main import create_app
from app.research_results import success
from tests.test_research import identity, headers, create, material
from tests.test_research_pats import pat_client, issue, call  # noqa: F401 (fixture)
from tests.test_posts import make_draft, commit, proposal_content, content
from tests.test_policy_publication import publish as publish_document, connect
from tests.test_post_publications import publish as publish_post
from tests.test_issue107_agent_post_blocks import formatted_post, save_args, node
from tests.test_post_blocks_storage import post_storage_snapshot

AGENT = '/api/research/agent/v1/'


def agent(client, auth):
    return issue(client, auth)['token']


def audits(admin, owner):
    with admin.connect() as db:
        return db.execute(text('SELECT operation,status,summary FROM research.pat_audit WHERE owner_id=:owner '
                               'ORDER BY created_at'), {'owner': owner}).all()


def test_document_update_conflict_retry_and_human_draft(pat_client, admin):
    """test_agent_research_saves::test_document_direct_save_authors_conflicts_retry_and_human_draft"""
    client = pat_client
    owner, auth = identity(client, admin)
    doc = create(client, auth, 'documents')
    draft_body = {'documentId': doc['id'], 'baseDocumentVersion': 1,
                  'baseVersionId': doc['latestVersion']['id'], 'title': 'Human', 'content': 'Dirty human draft'}
    draft = client.post('/api/research/document-drafts', json=draft_body, headers=headers(auth)).json()
    token = agent(client, auth)
    args = {'id': doc['id'], 'expectedVersion': 1, 'title': 'Agent', 'content': 'Saved source', 'mutationId': str(uuid.uuid4())}
    result = call(client, token, 'research_document_update', args)
    assert result.status_code == 200, result.text
    saved = result.json()
    assert success('research_document_update', saved, args)
    assert saved['version'] == saved['latestVersion']['number'] == 2
    assert 'author' not in saved['latestVersion']
    assert saved['saved']['versionId'] == saved['latestVersion']['id']
    assert call(client, token, 'research_document_update', args).json() == saved
    conflict = call(client, token, 'research_document_update', {**args, 'mutationId': str(uuid.uuid4())})
    assert conflict.status_code == 409
    assert conflict.json()['error']['details']['current']['latestVersion']['id'] == saved['latestVersion']['id']
    assert client.get('/api/research/document-drafts/' + draft['id']).json() == draft
    versions = client.get('/api/research/documents/' + doc['id'] + '/versions').json()['items']
    assert len(versions) == 2 and all('author' not in version for version in versions)
    human = client.patch('/api/research/documents/' + doc['id'],
                         json={'title': 'Restored', 'content': doc['content'], 'expectedVersion': 2}, headers=headers(auth))
    assert human.status_code == 200, human.text
    assert 'author' not in human.json()['latestVersion']


def test_new_post_save_keeps_draft_and_refuses_propose_publish_withdraw_and_post_archive(pat_client, admin):
    """test_agent_research_saves::test_new_post_save_preserves_draft_and_rejects_old_propose_publish_and_archive,
    and the PAT half of test_post_blocks_storage::test_retired_propose_tool_never_replays_or_mutates_retained_data."""
    client = pat_client
    owner, auth = identity(client, admin)
    draft = make_draft(client, auth, content='Human original')
    token = agent(client, auth)
    args = {**proposal_content(content='Agent source'), 'mutationId': str(uuid.uuid4()),
            'draftId': draft['id'], 'expectedDraftRevision': 1}
    result = call(client, token, 'research_post_save', args)
    assert result.status_code == 200, result.text
    post = result.json()
    assert success('research_post_save', post, args)
    assert post['latestVersion']['textProjection'] == 'Agent source'
    assert 'author' not in post['latestVersion']
    assert post['saved']['destination']['path'] == '/write/' and post['publication'] is None
    assert client.get('/api/research/post-drafts/' + draft['id']).json() == draft
    assert call(client, token, 'research_post_save', args).json() == post
    before = post_storage_snapshot(admin)
    assert call(client, token, 'research_post_propose', args).status_code == 403
    assert call(client, token, 'research_post_propose', {**args, 'mutationId': str(uuid.uuid4())}).status_code == 403
    for name in ('research_post_publish', 'research_post_withdraw'):
        assert call(client, token, name, {}).status_code == 403
    assert call(client, token, 'research_archive', {
        'type': 'post', 'id': post['id'], 'expectedVersion': 1, 'mutationId': str(uuid.uuid4())}).status_code == 422
    assert post_storage_snapshot(admin) == before
    assert client.get('/api/research/posts/' + post['id']).json()['publication'] is None


def test_agent_versions_do_not_modify_public_snapshots(pat_client, admin):
    """test_agent_research_saves::test_agent_versions_do_not_modify_public_snapshots_or_expose_conversation_in_public_materials"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    args = {**material(), 'mutationId': str(uuid.uuid4())}
    source = call(client, token, 'research_material_save', args).json()
    assert success('research_material_save', source, args)
    doc = create(client, auth, 'documents')
    connect(client, auth, doc, source)
    publication = publish_document(client, auth, doc)
    before = client.get('/api/public/documents/' + doc['id']).json()
    assert all('author' not in item for item in before['materials'])
    changed = call(client, token, 'research_document_update', {
        'id': doc['id'], 'expectedVersion': publication['expectedVersion'] if 'expectedVersion' in publication else 2,
        'title': 'New private title', 'content': 'Private body', 'mutationId': str(uuid.uuid4())})
    assert changed.status_code == 200, changed.text
    assert client.get('/api/public/documents/' + doc['id']).json() == before


def test_foreign_item_and_non_writer_cannot_write_public_read_needs_no_pat(pat_client, admin):
    """test_agent_research_saves::test_foreign_and_public_context_cannot_write. The chatbot's public-page
    context has no PAT form: the PAT equivalent is a non-writer PAT (commenter) and research_page_context
    being unavailable; public reads go through /api/public without a bearer."""
    client = pat_client
    first, auth = identity(client, admin)
    doc = create(client, auth, 'documents')
    publish_document(client, auth, doc)
    other, other_auth = identity(client, admin, '222222')
    token = agent(client, other_auth)
    def history():
        # Publishing raises the concurrency version without adding a history row (review b1b r1):
        # compare the item's history before and after the refused calls, not a fixed count.
        with admin.connect() as db:
            return db.execute(text('SELECT to_jsonb(v) FROM research.versions v WHERE item_id=:id ORDER BY number'),
                              {'id': doc['id']}).scalars().all()
    before = history()
    assert before
    args = {'id': doc['id'], 'expectedVersion': 2, 'title': 'Foreign', 'content': 'Denied', 'mutationId': str(uuid.uuid4())}
    assert call(client, token, 'research_document_update', args).status_code == 404
    reader, reader_auth = identity(client, admin, '333333', role='commenter')
    reader_token = agent(client, reader_auth)
    assert call(client, reader_token, 'research_document_update', args).status_code == 403
    assert call(client, token, 'research_page_context', {}).status_code == 403
    client.cookies.clear()
    assert client.get('/api/public/documents/' + doc['id']).status_code == 200
    assert history() == before


def test_every_mutation_response_satisfies_shared_terminal_contract(pat_client, admin):
    """test_agent_research_saves::test_every_mutation_real_response_satisfies_shared_terminal_contract"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    def checked(name, args):
        body = {**args, 'mutationId': str(uuid.uuid4())}
        reply = call(client, token, name, body)
        assert reply.status_code == 200, reply.text
        result = reply.json()
        assert success(name, result, body), (name, 'response contract mismatch')
        assert success(name, result), (name, 'stored result contract mismatch')
        return result
    document = checked('research_document_save', {'title': 'Document', 'content': 'Sources'})
    source = checked('research_material_save', material())
    checked('research_document_update', {'id': document['id'], 'expectedVersion': 1,
        'title': 'Revised document', 'content': 'Updated source'})
    assert checked('research_material_update', {**material(), 'id': source['id'], 'expectedVersion': 1})['versionCreated'] is False
    assert checked('research_material_update', {**material(title='Revised'), 'id': source['id'], 'expectedVersion': 1})['versionCreated'] is True
    relation = checked('research_relation_save', {'source': {'type': 'document', 'id': document['id']},
        'target': {'type': 'material', 'id': source['id']}, 'kind': 'uses_data', 'description': 'Cites the source', 'directed': True})
    revised = checked('research_relation_update', {'id': relation['id'], 'expectedVersion': 1,
        'kind': 'supports', 'description': 'Verified source'})
    checked('research_post_save', {**proposal_content(content='Cited source'), 'documentIds': [document['id']]})
    checked('research_archive', {'type': 'relation', 'id': relation['id'], 'expectedVersion': revised['version']})


def test_post_update_keeps_public_snapshot_and_human_resolution(pat_client, admin):
    """test_agent_research_regressions::test_post_update_public_snapshot_and_human_resolution"""
    client = pat_client
    owner, auth = identity(client, admin)
    post = commit(client, auth, make_draft(client, auth, content='Initial public body'))
    publish_post(client, auth, post)
    post = client.get('/api/research/posts/' + post['id']).json()
    public_path = '/api/public/posts/' + post['latestVersion']['slug']
    public_response = client.get(public_path)
    assert public_response.status_code == 200, public_response.text
    before_public = public_response.json()
    active = make_draft(client, auth, post, content='Human dirty body')
    token = agent(client, auth)
    args = {**proposal_content(content='Agent private body'), 'postId': post['id'], 'expectedVersion': post['version'],
            'draftId': active['id'], 'expectedDraftRevision': active['revision'], 'mutationId': str(uuid.uuid4())}
    stale = call(client, token, 'research_post_save', {**args, 'expectedDraftRevision': active['revision'] + 1})
    assert stale.status_code == 409, stale.text
    assert stale.json()['error']['details']['currentDraft'] == active
    result = call(client, token, 'research_post_save', args)
    assert result.status_code == 200, result.text
    saved = result.json()
    assert 'author' not in saved['latestVersion']
    assert client.get('/api/research/post-drafts/' + active['id']).json() == active
    assert client.get(public_path).json() == before_public
    assert call(client, token, 'research_post_save', args).json() == saved
    conflict = call(client, token, 'research_post_save', {**args, 'mutationId': str(uuid.uuid4())})
    assert conflict.status_code == 409
    assert conflict.json()['error']['details']['current']['id'] == post['id']
    route = '/api/research/post-drafts/' + active['id'] + '/commit'
    human = {'expectedDraftRevision': active['revision'], 'expectedVersion': saved['version']}
    refused = client.post(route, json=human, headers=headers(auth))
    assert refused.status_code == 409, refused.text
    resolved = client.post(route, json={**human, 'resolvedBaseVersionId': saved['latestVersion']['id']}, headers=headers(auth))
    assert resolved.status_code == 200, resolved.text
    assert 'author' not in resolved.json()['post']['latestVersion']
    assert client.get(public_path).json() == before_public


def test_concurrent_writes_have_one_winner_and_one_snapshot(pat_client, admin):
    """test_agent_research_regressions::test_concurrent_agent_writes_have_one_winner_and_exactly_one_snapshot"""
    client = pat_client
    owner, auth = identity(client, admin)
    doc = create(client, auth, 'documents')
    token = agent(client, auth)
    args = {'id': doc['id'], 'expectedVersion': 1, 'title': 'Concurrent', 'content': 'Saved once'}
    def write(_):
        return call(client, token, 'research_document_update', {**args, 'mutationId': str(uuid.uuid4())}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(write, range(2))) == [200, 409]
    versions = client.get('/api/research/documents/' + doc['id'] + '/versions').json()['items']
    assert len(versions) == 2
    assert 'author' not in versions[0]


def test_author_and_publish_fields_rejected_and_foreign_draft_does_not_leak(pat_client, admin):
    """test_agent_research_regressions::test_author_and_publish_fields_rejected_and_foreign_draft_does_not_leak"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    other, other_auth = identity(client, admin, '222222')
    foreign = make_draft(client, other_auth, content='FOREIGN PRIVATE DRAFT')
    args = {**proposal_content(content='Agent source'), 'mutationId': str(uuid.uuid4())}
    for extra in [{'author': {'kind': 'human'}}, {'publish': True}]:
        response = call(client, token, 'research_post_save', {**args, **extra})
        assert response.status_code == 422, response.text
    response = call(client, token, 'research_post_save', {**args, 'draftId': foreign['id'], 'expectedDraftRevision': foreign['revision']})
    assert response.status_code == 404, response.text
    assert 'FOREIGN PRIVATE DRAFT' not in response.text and 'currentDraft' not in response.text
    with admin.connect() as db:
        assert db.execute(text('SELECT count(*) FROM research.posts')).scalar_one() == 0


def test_markdown_save_on_formatted_post_is_refused_then_allowed(pat_client, admin):
    """test_issue107_agent_post_blocks::test_markdown_save_on_formatted_post_is_refused_then_allowed"""
    client = pat_client
    owner, auth = identity(client, admin)
    post = formatted_post(client, auth)
    assert post['latestVersion']['formatSummary']['omittedProperties'] == ['color']
    token = agent(client, auth)
    refused = call(client, token, 'research_post_save', save_args(post, {'format': 'markdown', 'text': 'Rewritten'}))
    assert refused.status_code == 422, refused.text
    error = refused.json()['error']
    assert error['code'] == 'formatting_would_be_lost'
    assert error['details']['properties'] == ['color'] and 'post-block-patch' in error['details']['hint']
    assert client.get('/api/research/posts/' + post['id']).json()['version'] == post['version']
    allowed = call(client, token, 'research_post_save',
                   save_args(post, {'format': 'markdown', 'text': 'Rewritten', 'allowFormatLoss': True}))
    assert allowed.status_code == 200, allowed.text
    assert allowed.json()['latestVersion']['formatSummary']['lossy'] is False


def test_patch_save_keeps_untouched_formatting_ids_and_cas(pat_client, admin):
    """test_issue107_agent_post_blocks::test_patch_save_keeps_untouched_formatting_ids_and_cas"""
    client = pat_client
    owner, auth = identity(client, admin)
    post = formatted_post(client, auth)
    plain, red = post['latestVersion']['content']['blocks']
    token = agent(client, auth)
    args = save_args(post, {'format': 'post-block-patch', 'operations': [
        {'op': 'replace', 'id': plain['id'], 'block': {**plain, 'runs': [{'text': 'Plain, revised', 'marks': []}]}}]})
    saved = call(client, token, 'research_post_save', args)
    assert saved.status_code == 200, saved.text
    result = saved.json()
    blocks = result['latestVersion']['content']['blocks']
    assert [block['id'] for block in blocks] == [plain['id'], red['id']] and blocks[1] == red
    assert [change['baseBlockId'] for change in result['formatChanges']] == [plain['id']]
    assert call(client, token, 'research_post_save', args).json() == result
    stale = call(client, token, 'research_post_save', {**args, 'mutationId': str(uuid.uuid4())})
    assert stale.status_code == 409
    bad = save_args({**post, 'version': result['version']}, {'format': 'post-block-patch', 'operations': [
        {'op': 'insert', 'afterId': red['id'], 'block': {'id': node(), 'type': 'paragraph', 'runs': [{'text': 'x', 'marks': ['bogus']}]}}]})
    rejected = call(client, token, 'research_post_save', bad)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()['error']['details']['path'].startswith('/contentInput/operations/0/block/runs/0/marks')
    human = client.get('/api/research/posts/' + post['id']).json()
    assert human['version'] == result['version'] and human['latestVersion']['content'] == result['latestVersion']['content']


def test_router_requires_a_pat_bearer_and_refuses_extra_fields_and_publish(pat_client, admin):
    """test_research_agent_api::test_public_router_requires_separate_bearer_and_internal_callback_cannot_use_it
    (default-off half: test_agent_router_is_not_found_while_disabled)."""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    path = AGENT + 'research_list'
    assert client.post(path, json={'type': 'document'}).status_code == 401
    browser = client.cookies.get('anxious_session')
    assert client.post(path, json={'type': 'document'}, headers={'Authorization': 'Bearer ' + browser}).status_code == 401
    assert client.post(path, json={'type': 'document'},
                       headers={'Authorization': 'Bearer ' + token, 'X-Extra': 'x'}).status_code == 200
    assert call(client, token, 'research_list', {'type': 'document', 'ownerId': str(uuid.uuid4())}).status_code == 422
    assert call(client, token, 'research_post_publish', {}).status_code == 403
    # Well-formed ToolRequest (review b1b r1): without sessionId/requestId FastAPI answered 422 before auth.
    internal = client.post('/api/internal/research/tools', json={'sessionId': str(uuid.uuid4()), 'requestId': str(uuid.uuid4()),
                           'name': 'research_get', 'arguments': {}}, headers={'Authorization': 'Bearer ' + token})
    assert internal.status_code in {401, 403, 404}


def test_agent_router_is_not_found_while_disabled(client, admin):
    """Default-off real app: no RESEARCH_AGENT_API_ENABLE, the route answers 404 for any bearer."""
    identity(client, admin)
    reply = client.post(AGENT + 'research_list', json={'type': 'document'},
                        headers={'Authorization': 'Bearer rpat1.' + str(uuid.uuid4()) + '.' + 'a' * 43})
    assert reply.status_code == 404


def test_invalid_success_rolls_back_write_and_idempotency_but_audits_failure(pat_client, admin, monkeypatch):
    """test_research_agent_api::test_invalid_success_rolls_back_write_and_idempotency_but_records_failure"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    monkeypatch.setattr('app.research_receipts.success', lambda *args: False)
    key = str(uuid.uuid4())
    reply = call(client, token, 'research_document_save', {'title': 'Must rollback', 'content': 'no committed version', 'mutationId': key})
    assert reply.status_code == 503
    with admin.connect() as db:
        assert db.execute(text("SELECT count(*) FROM research.versions WHERE title='Must rollback'")).scalar_one() == 0
        assert db.execute(text('SELECT count(*) FROM research.idempotency WHERE key=:key'), {'key': key}).scalar_one() == 0
    rows = audits(admin, owner)
    assert [(row.operation, row.status) for row in rows] == [('research_document_save', 'failed')]
    assert 'saved' not in rows[-1].summary


@pytest.mark.parametrize('known', [True, False])
def test_domain_error_after_mutation_rolls_back_action_but_commits_safe_failure(pat_client, admin, monkeypatch, known):
    """test_research_agent_api::test_domain_error_after_mutation_rolls_back_action_but_commits_safe_failure"""
    from app.research import ResearchError
    from app.pat_calls import dispatch
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    assert call(client, token, 'research_list', {'type': 'document'}).status_code == 200
    def fail_after_write(store, operation, arguments):
        dispatch(store, operation, arguments)
        raise ResearchError('unsupported_content' if known else 'future_internal', 'private message', 422,
            {'code': 'unsupported_content', 'path': '/contentInput/text'} if known else {'private': 'private detail'})
    monkeypatch.setattr('app.pat_calls.dispatch', fail_after_write)
    key = str(uuid.uuid4())
    reply = call(client, token, 'research_document_save', {'title': 'Rollback domain error', 'content': 'Must not commit', 'mutationId': key})
    reason = 'unsupported_content' if known else 'not_ready'
    assert reply.status_code == (422 if known else 503)
    assert reply.json()['error']['code'] == reason
    if known:
        assert reply.json()['error']['details'] == {'code': reason, 'path': '/contentInput/text'}
    else:
        assert 'details' not in reply.json()['error']
    with admin.connect() as db:
        assert db.execute(text("SELECT count(*) FROM research.versions WHERE title='Rollback domain error'")).scalar_one() == 0
        assert db.execute(text('SELECT count(*) FROM research.idempotency WHERE key=:key'), {'key': key}).scalar_one() == 0
    # The initial read and exactly one failed call remain committed.
    rows = audits(admin, owner)
    assert [(row.operation, row.status) for row in rows] == [('research_list', 'succeeded'), ('research_document_save', 'failed')]
    failure = rows[-1].summary
    assert failure.get('code') == reason
    assert not ({'saved', 'target', 'details', 'arguments'} & failure.keys())
    assert 'private' not in reply.text + json.dumps(failure)
    assert client.app.state.engine.pool.checkedout() == 0


def test_audit_commits_with_the_mutation_and_the_api_cannot_rewrite_it(pat_client, admin):
    """test_research_agent_api::test_receipts_commit_with_mutation_and_refresh_cannot_forge_or_erase_them.
    The PAT record is research.pat_audit; the API role may only SELECT/INSERT it."""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    saved = call(client, token, 'research_document_save', {'title': 'Real save',
        'content': 'Source body', 'mutationId': str(uuid.uuid4())}).json()
    rows = audits(admin, owner)
    assert rows[-1].status == 'succeeded' and rows[-1].summary['saved'] == saved['saved']
    assert token not in json.dumps([row.summary for row in rows])
    assert len(saved['saved']['versionId']) == 36
    with admin.connect() as db:
        for privilege in ('UPDATE', 'DELETE', 'TRUNCATE'):
            assert not db.execute(text("SELECT has_table_privilege('anxious_api','research.pat_audit',:p)"),
                                  {'p': privilege}).scalar_one()


def test_five_concurrent_calls_release_connections_without_nested_checkout(pat_client, admin):
    """test_research_agent_api::test_five_same_conversation_calls_release_connections_without_nested_checkout"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    def read(_):
        return call(client, token, 'research_list', {'type': 'document'}).status_code
    with ThreadPoolExecutor(max_workers=5) as pool:
        assert list(pool.map(read, range(5))) == [200] * 5
    assert client.app.state.engine.pool.checkedout() == 0


@pytest.mark.parametrize('bad_text', ['\ud800', '<script>private body</script>'])
def test_boundary_errors_have_safe_json_pointer(pat_client, admin, bad_text):
    """test_post_blocks_storage::test_codex_boundary_errors_have_safe_json_pointer"""
    client = pat_client
    owner, auth = identity(client, admin)
    token = agent(client, auth)
    value = content()
    value.pop('content')
    value['mutationId'] = str(uuid.uuid4())
    value['contentInput'] = {'format': 'markdown', 'text': bad_text}
    before = post_storage_snapshot(admin)
    # Escaped surrogate parsing and Markdown conversion through the production router,
    # including its action savepoint and the failed audit row.
    result = client.post(AGENT + 'research_post_save', content=json.dumps(value),
                         headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    assert result.status_code == 422, result.text
    assert result.json()['error']['code'] == 'unsupported_content'
    assert result.json()['error']['details'] == {'path': '/contentInput/text', 'code': 'unsupported_content'}
    assert post_storage_snapshot(admin) == before
    rows = audits(admin, owner)
    assert [(row.operation, row.status) for row in rows] == [('research_post_save', 'failed')]
    receipt = rows[0].summary
    assert receipt.get('code') == 'unsupported_content'
    assert not ({'saved', 'target', 'details', 'arguments'} & receipt.keys())
    assert 'private body' not in result.text + json.dumps(receipt)
    assert client.app.state.engine.pool.checkedout() == 0


def test_old_schema_refuses_agent_writes(pat_client, admin):
    """test_writing::test_old_schema_refuses_writing_and_never_falls_back_to_direct_tool_update"""
    client = pat_client
    owner, auth = identity(client, admin)
    doc = create(client, auth, 'documents')
    token = agent(client, auth)
    mutation_id = str(uuid.uuid4())
    with admin.begin() as db:
        original_marker = db.execute(text('SELECT version_num FROM research.alembic_version')).scalar_one()
        db.execute(text("UPDATE research.alembic_version SET version_num='0004_publication'"))
    try:
        reply = call(client, token, 'research_document_update', {'id': doc['id'],
            'expectedVersion': 1, 'title': 'Not direct', 'content': 'Not direct', 'mutationId': mutation_id})
        assert reply.status_code == 503 and reply.json()['error']['code'] == 'not_ready'
        assert client.get('/api/research/documents/' + doc['id']).status_code == 503
        with admin.connect() as db:
            assert db.execute(text('SELECT content FROM research.versions WHERE item_id=:id'), {'id': doc['id']}).scalar_one() == doc['content']
            assert db.execute(text('SELECT count(*) FROM research.versions WHERE item_id=:id'), {'id': doc['id']}).scalar_one() == 1
            assert db.execute(text('SELECT count(*) FROM research.idempotency WHERE key=:key'), {'key': mutation_id}).scalar_one() == 0
        assert audits(admin, owner) == []
        assert client.app.state.engine.pool.checkedout() == 0
    finally:
        with admin.begin() as db:
            db.execute(text('UPDATE research.alembic_version SET version_num=:marker'), {'marker': original_marker})


def test_cached_result_with_author_is_hidden_without_rewriting_version_or_cache(pat_client, admin):
    """test_issue104_research_cleanup::test_old_cached_codex_result_is_hidden_without_rewriting_version_receipt_or_cache"""
    client = pat_client
    owner, auth = identity(client, admin)
    doc = create(client, auth, 'documents')
    created = issue(client, auth)
    token = created['token']
    args = {'id': doc['id'], 'expectedVersion': 1, 'title': 'Agent version', 'content': 'Saved', 'mutationId': str(uuid.uuid4())}
    saved = call(client, token, 'research_document_update', args)
    assert saved.status_code == 200, saved.text
    result = saved.json()
    legacy = deepcopy(result)
    legacy['latestVersion']['author'] = {'kind': 'pat', 'credentialId': created['credential']['id'], 'name': 'External researcher'}
    with admin.begin() as db:
        db.execute(text('UPDATE research.idempotency SET response=CAST(:response AS jsonb) WHERE owner_id=:owner AND key=:key'),
                   {'response': json.dumps(legacy), 'owner': owner, 'key': args['mutationId']})
    replay = call(client, token, 'research_document_update', args)
    assert replay.status_code == 200 and replay.json() == result
    conflict = call(client, token, 'research_document_update', {**args, 'mutationId': str(uuid.uuid4())})
    assert conflict.status_code == 409 and 'author' not in conflict.json()['error']['details']['current']['latestVersion']
    versions = client.get('/api/research/documents/' + doc['id'] + '/versions').json()['items']
    assert len(versions) == 2 and all('author' not in version for version in versions)
    with admin.connect() as db:
        rows = db.execute(text('SELECT author_kind,author_credential_id FROM research.versions WHERE item_id=:id ORDER BY number'),
                          {'id': doc['id']}).all()
        assert rows[0].author_kind == 'human' and rows[0].author_credential_id is None
        assert rows[1].author_kind == 'pat' and str(rows[1].author_credential_id) == created['credential']['id']
        assert db.execute(text('SELECT response FROM research.idempotency WHERE owner_id=:owner AND key=:key'),
                          {'owner': owner, 'key': args['mutationId']}).scalar_one() == legacy
    saves = [row.summary for row in audits(admin, owner) if row.operation == 'research_document_update' and row.status == 'succeeded']
    assert len(saves) == 2 and saves[0]['saved']['versionId'] == saves[1]['saved']['versionId'] == result['latestVersion']['id']


def test_membership_revocation_waits_for_admitted_call_then_denies_later_calls(pat_client, admin, monkeypatch):
    """test_policy_publication::test_membership_revocation_waits_for_admitted_tool_then_denies_later_calls"""
    from app.research import Store
    client = pat_client
    _, auth = identity(client, admin, role='admin')
    manager_cookie = dict(client.cookies)
    target, target_auth = identity(client, admin, '222222')
    secret = agent(client, target_auth)
    with admin.begin() as db:
        version = db.execute(text('SELECT updated_at FROM auth.accounts WHERE id=:id'), {'id': target}).scalar_one().isoformat()
    admitted, release = Event(), Event()
    original = Store.create_item
    def hold(store, kind, body):
        admitted.set()
        assert release.wait(5)
        return original(store, kind, body)
    monkeypatch.setattr(Store, 'create_item', hold)
    tool_body = {'title': 'Admitted before revocation', 'content': 'Committed once', 'mutationId': str(uuid.uuid4())}
    def call_tool():
        return call(client, secret, 'research_document_save', tool_body)
    def revoke():
        with TestClient(create_app(), base_url=auth['Origin'], cookies=manager_cookie) as actor:
            return actor.put('/api/admin/accounts/' + str(target) + '/membership', json={'role': 'commenter', 'isApproved': False,
                'reason': 'Concurrent fixture revoke', 'expectedVersion': version}, headers=headers(auth))
    with ThreadPoolExecutor(max_workers=2) as pool:
        tool = pool.submit(call_tool)
        assert admitted.wait(5)
        change = pool.submit(revoke)
        try:
            deadline = time.monotonic() + 4
            blocked = False
            while time.monotonic() < deadline:
                with admin.connect() as db:
                    blocked = db.execute(text("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE query LIKE '%SELECT research.set_membership%' "
                                              "AND cardinality(pg_blocking_pids(pid))>0)")).scalar_one()
                if blocked:
                    break
                time.sleep(0.01)
            assert blocked and not change.done()
        finally:
            release.set()
        assert tool.result(timeout=5).status_code == 200
        assert change.result(timeout=5).status_code == 200
    assert call_tool().status_code == 403
    with admin.connect() as db:
        assert db.execute(text("SELECT count(*) FROM research.items WHERE owner_id=:id AND kind='document'"), {'id': target}).scalar_one() == 1
