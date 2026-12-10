"""Agent research router `/api/research/agent/v1/{operation}`: PAT (rpat1.) bearers only (#124).

The calls run in pat_calls. Any other bearer is 401 (the chatbot turn grants are gone).
"""
from .research import ResearchError, fail
from .research_tools import TOOLS
from .research_credentials import redact
from . import research_api_budget as budget
from . import research_receipts as receipts

OPERATIONS = frozenset(TOOLS)


def require_schema(connection):
    from .research_schema_contract import SERVED, validate_research
    try:
        revision = validate_research(connection)
    except RuntimeError:
        fail('not_ready', 'Research schema is not ready', 503)
    if revision not in SERVED:
        fail('not_ready', 'Research schema is not ready', 503)


def operation_failure(error):
    """Preserve known domain statuses/details; unknown categories fail closed."""
    known = isinstance(error, ResearchError) and error.code in receipts.ERRORS
    reason = error.code if known else 'not_ready' if isinstance(error, ResearchError) else 'validation_error'
    code = error.status if known else 503 if isinstance(error, ResearchError) else 422
    if reason == 'not_ready':
        code = 503
    result = {'error': {'code': reason, 'message': 'Research operation failed'}}
    if known and error.details is not None:
        from .version_authors import without_version_authors
        result['error']['details'] = redact(without_version_authors(error.details))
    return result, code


def refined(failure, result, code):
    """#107 R4: find a failed patch's causing operation after the transaction and graph lock end.

    Inside the lock the response holds the final document's first error at
    /contentInput/operations; the receipt keeps that code. The bounded replay
    runs on a copy of the base and writes nothing.
    """
    from .post_block_patch import PatchFailure, refine
    return operation_failure(refine(failure)) if isinstance(failure, PatchFailure) else (result, code)


def bearer(request):
    values = request.headers.getlist('authorization')
    if len(values) != 1 or not values[0].startswith('Bearer '):
        fail('unauthenticated', 'Research authentication required', 401)
    value = values[0][7:]
    return value


def register(app, sessions, settings, response):
    """Route and request-local SQL/lock budget for PAT management, rate admission and agent calls."""
    from fastapi import Request
    budget.install(app.state.engine)

    @app.post(settings.base_path + '/api/research/agent/v1/{operation}')
    def call(operation: str, body: dict, request: Request):
        if not app.state.research_agent_api_enabled:
            fail('not_found', 'Not found', 404)
        if operation not in OPERATIONS:
            fail('tool_not_allowed', 'Research operation is unavailable', 403)
        token = bearer(request)
        if not token.startswith('rpat1.'):
            fail('unauthenticated', 'Research authentication required', 401)
        from .pat_calls import call as pat_call
        return pat_call(app, sessions, operation, body, token, response)
