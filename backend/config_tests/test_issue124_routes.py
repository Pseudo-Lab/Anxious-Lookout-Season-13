"""#124: the assembled API has no chatbot or proposal route; the PAT post-save input keeps its schema identity.

No DB: create_app never connects at construction.
"""
from fastapi.routing import APIRoute

from app.main import create_app
from config_tests.test_transport_middleware import settings

REMOVED = ('/proposals', '/post-proposals', '/document-proposals', '/research/sessions', '/research/codex',
           '/api/internal', '/research-calls')


def paths(monkeypatch):
    for name in ('RESEARCH_AGENT_API_ENABLE', 'CODEX_USER_RUNNERS_ENABLE', 'CODEX_RUNNERS_FILE'):
        monkeypatch.delenv(name, raising=False)
    app = create_app(settings())
    return {route.path for route in app.routes if isinstance(route, APIRoute)}


def test_no_chatbot_or_proposal_route_is_registered(monkeypatch):
    found = paths(monkeypatch)
    # Not vacuous: the human writing paths and the PAT agent router are present.
    assert {'/api/research/document-drafts', '/api/research/post-drafts',
            '/api/research/agent/v1/{operation}'} <= found
    assert sorted(path for path in found if any(part in path for part in REMOVED)) == []


def test_pat_post_save_input_keeps_its_published_identity():
    from app.agent_saves import SavePost
    from app.post_inputs import Propose
    from app.research_tools import TOOLS
    assert SavePost is Propose and TOOLS['research_post_save'][0] is Propose
    assert Propose.model_json_schema()['title'] == 'Propose'
