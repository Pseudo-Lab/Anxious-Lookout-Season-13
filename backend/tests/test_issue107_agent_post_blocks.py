"""Review-owned #107 DB/API gate: agent post-blocks saves, loss refusal, pre-#107 replay.

Not run by back (unit tests only); see config_tests/test_agent_post_blocks.py for pure boundaries.
"""
from copy import deepcopy
import json
from uuid import uuid4

from sqlalchemy import text

from app.post_blocks import LEGACY_FORMAT_SUMMARY
from tests.test_research import identity, headers
from tests.test_research_pats import pat_client, issue, call
from tests.test_posts import make_draft, commit, proposal_content


def node():
    return str(uuid4())


def formatted_post(client, auth):
    """A human-saved post whose second paragraph is colored (Markdown cannot keep it)."""
    content = {'format': 'post-blocks', 'version': 1, 'blocks': [
        {'id': node(), 'type': 'paragraph', 'runs': [{'text': 'Plain', 'marks': []}]},
        {'id': node(), 'type': 'paragraph', 'runs': [{'text': 'Red', 'marks': [{'color': '#FF0000'}]}]}]}
    return commit(client, auth, make_draft(client, auth, content=content))


def save_args(post, content_input):
    value = proposal_content()
    value.update(contentInput=content_input, postId=post['id'], expectedVersion=post['version'], mutationId=str(uuid4()))
    return value


def test_pre107_cached_post_result_replays_on_the_pat_path(pat_client, admin):
    owner, auth = identity(pat_client, admin)
    token = issue(pat_client, auth)['token']
    args = {**proposal_content(content='Plain body'), 'mutationId': str(uuid4())}
    saved = call(pat_client, token, 'research_post_save', args)
    assert saved.status_code == 200, saved.text
    legacy = deepcopy(saved.json())
    legacy.pop('formatChanges')
    legacy['latestVersion']['formatSummary'] = deepcopy(LEGACY_FORMAT_SUMMARY)
    with admin.begin() as db:
        db.execute(text('UPDATE research.idempotency SET response=CAST(:response AS jsonb) WHERE owner_id=:owner AND key=:key'),
                   {'response': json.dumps(legacy), 'owner': owner, 'key': args['mutationId']})
    replay = call(pat_client, token, 'research_post_save', args)
    assert replay.status_code == 200, replay.text
    assert replay.json() == legacy
    with admin.connect() as db:
        statuses = db.execute(text("SELECT status FROM research.pat_audit WHERE owner_id=:owner AND operation='research_post_save'"),
                              {'owner': owner}).scalars().all()
    assert sorted(statuses) == ['succeeded', 'succeeded']


def unhashable_format_args():
    # review 7e44e7a blocker: an object/array format returned 500 on the PAT and owner Codex paths.
    for bad in ({}, ['markdown']):
        args = {**proposal_content(), 'mutationId': str(uuid4())}
        args['contentInput'] = {'format': bad, 'text': 'x'}
        yield args


def assert_format_pointer(reply):
    assert reply.status_code == 422, reply.text
    error = reply.json()['error']
    assert error['code'] == 'validation_error' and error['details']['path'] == '/contentInput/format'


def test_unhashable_format_is_a_422_pointer_on_the_pat_path(pat_client, admin):
    owner, auth = identity(pat_client, admin)
    token = issue(pat_client, auth)['token']
    for args in unhashable_format_args():
        assert_format_pointer(call(pat_client, token, 'research_post_save', args))
