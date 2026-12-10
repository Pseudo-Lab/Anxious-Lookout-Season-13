"""#124: the API (app.main / app.serve) and its PAT/agent path carry no chatbot, runner or broker module.

No DB, no network: a fresh interpreter checks the import closure, and a bare FastAPI app with an
unconnected engine checks the router and the SQL/lock budget installation.
"""
import json
import os
import subprocess
import sys
from types import SimpleNamespace
import uuid

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine

from app.research import ResearchError

SOURCE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOTS = ('app.main', 'app.serve', 'app.research_api', 'app.pat_calls', 'app.pat_management', 'app.research_pats',
         'app.research_rate', 'app.research_api_budget', 'app.research_credentials', 'app.research_receipts',
         'app.research_tools', 'app.agent_saves', 'app.pat_distribution', 'app.admin', 'app.restore_research')
REMOVED = ('app.conversations', 'app.chat_stream', 'app.codex_policy', 'app.page_scope', 'app.research_turn_api',
           'app.runner_http_budget', 'app.user_runners', 'app.user_runner_runtime', 'app.sql_budget')
REMOVED_PREFIXES = ('app.runner_', 'runner', 'broker', 'ops.runner_', 'ops.user_runner_')


def removed(name):
    return name in REMOVED or name.startswith(REMOVED_PREFIXES)


def test_api_import_closure_has_no_chatbot_module():
    script = ('import importlib, json, sys\n'
              'for name in ' + repr(ROOTS) + ':\n'
              '    importlib.import_module(name)\n'
              'print(json.dumps(sorted(sys.modules)))\n')
    done = subprocess.run([sys.executable, '-B', '-c', script], cwd=SOURCE, capture_output=True, text=True,
                          env={**os.environ, 'PYTHONPATH': SOURCE}, timeout=60)
    assert done.returncode == 0, done.stderr
    loaded = json.loads(done.stdout)
    assert set(ROOTS) <= set(loaded)
    assert [name for name in loaded if removed(name)] == []


def test_removed_modules_are_gone_from_the_source_tree():
    for name in REMOVED:
        assert not os.path.exists(os.path.join(SOURCE, *name.split('.')) + '.py'), name
    for directory in ('runner', 'broker'):
        assert not os.path.exists(os.path.join(SOURCE, directory)), directory
    app_files = os.listdir(os.path.join(SOURCE, 'app'))
    assert [name for name in app_files if name.startswith(('runner_', 'user_runner'))] == []


def bare_app(enabled=True):
    app = FastAPI()
    app.state.engine = create_engine('postgresql+psycopg://user@127.0.0.1:1/none')  # never connected here
    app.state.research_agent_api_enabled = enabled
    app.state.research_policy = 'editors'

    @app.exception_handler(ResearchError)
    async def domain(request, error):
        from fastapi.responses import JSONResponse
        return JSONResponse({'error': {'code': error.code}}, status_code=error.status)

    from app.research_api import register
    register(app, sessions=None, settings=SimpleNamespace(base_path=''), response=lambda value, status=200: value)
    return app


def test_router_registers_route_and_budget_without_the_chatbot():
    app = bare_app()
    paths = {route.path for route in app.routes}
    assert '/api/research/agent/v1/{operation}' in paths
    assert app.state.engine._research_api_budget_installed is True
    assert not hasattr(app.state, 'research_turn_call')


def test_router_gates_before_any_database_use():
    client = TestClient(bare_app(), raise_server_exceptions=True)
    url = '/api/research/agent/v1/'
    # Unknown or retired operation, then malformed/absent bearer: no session or engine use (sessions=None).
    for operation in ('research_page_context', 'research_post_publish', 'runner_shell_authorize'):
        assert client.post(url + operation, json={},
                           headers={'Authorization': 'Bearer rpat1.x'}).json() == {'error': {'code': 'tool_not_allowed'}}
    assert client.post(url + 'research_list', json={}).status_code == 401
    # A non-PAT bearer (for example a retired chatbot turn grant) is unauthenticated.
    reply = client.post(url + 'research_list', json={},
                        headers={'Authorization': 'Bearer rturn1.' + str(uuid.uuid4())})
    assert reply.status_code == 401 and reply.json() == {'error': {'code': 'unauthenticated'}}
    disabled = TestClient(bare_app(enabled=False), raise_server_exceptions=True)
    assert disabled.post(url + 'research_list', json={},
                         headers={'Authorization': 'Bearer rpat1.x'}).status_code == 404


def test_pat_bearer_goes_to_pat_calls(monkeypatch):
    seen = []
    def pat_call(app, sessions, operation, body, token, response):
        seen.append((operation, body, token))
        return {'ok': True}
    monkeypatch.setattr('app.pat_calls.call', pat_call)
    client = TestClient(bare_app(), raise_server_exceptions=True)
    reply = client.post('/api/research/agent/v1/research_list', json={'type': 'document'},
                        headers={'Authorization': 'Bearer rpat1.abc'})
    assert reply.json() == {'ok': True} and seen == [('research_list', {'type': 'document'}, 'rpat1.abc')]
