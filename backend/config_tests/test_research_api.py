"""Agent research router helpers (#124: PAT only): flag gate, schema gate, failure mapping, safe receipts.
Synthetic values; no DB/model."""
from copy import deepcopy
import json
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.research import ResearchError
from app import research_receipts as receipts
from config_tests.research_result_fixtures import save_result


def test_enable_refuses_non_https443_before_routes_or_credentials(monkeypatch):
    from app.research import register_research
    monkeypatch.setenv('RESEARCH_AGENT_API_ENABLE', 'true')
    for origin in ('http://example.invalid', 'https://example.invalid:8443'):
        with pytest.raises(ValueError, match='HTTPS443'):
            register_research(SimpleNamespace(state=SimpleNamespace()), None,
                              SimpleNamespace(origin=origin), None, None)


@pytest.mark.parametrize('revision', [None, '0007_post_blocks', RuntimeError('private schema detail')])
def test_schema_drift_maps_to_fixed_503_without_exception_text(monkeypatch, revision):
    from app.research_api import require_schema
    def checked(_):
        if isinstance(revision, Exception):
            raise revision
        return revision
    monkeypatch.setattr('app.research_schema_contract.validate_research', checked)
    with pytest.raises(ResearchError) as caught:
        require_schema(None)
    assert caught.value.status == 503 and caught.value.code == 'not_ready'
    assert 'private' not in caught.value.message


@pytest.mark.parametrize('boundary,reason,status,path', [
    ('surrogate', 'unsupported_content', 422, '/contentInput/text'),
    ('html', 'unsupported_content', 422, '/contentInput/text'),
    ('bytes', 'payload_too_large', 413, '/contentInput/text'),
    ('length', 'content_limit_exceeded', 422, '/contentInput/text'),
    ('schema', 'unsupported_schema_version', 422, '/content/version'),
    ('shape', 'invalid_block_document', 422, '/content/blocks'),
])
def test_real_content_errors_keep_http_pointer_and_safe_failure_receipt(boundary, reason, status, path):
    from app.post_blocks import canonicalize
    from app.post_block_markdown import convert
    from app.post_proposals import MarkdownInput
    from app.research_api import operation_failure
    with pytest.raises(ResearchError) as caught:
        if boundary == 'surrogate':
            MarkdownInput.model_validate({'format': 'markdown', 'text': '\ud800'})
        elif boundary == 'html':
            convert('<script>private body</script>', 'unit')
        elif boundary in {'bytes', 'length'}:
            MarkdownInput.model_validate({'format': 'markdown', 'text': 'x' * (1048577 if boundary == 'bytes' else 200001)})
        elif boundary == 'schema':
            canonicalize({'format': 'post-blocks', 'version': 2, 'blocks': []})
        else:
            canonicalize({'format': 'post-blocks', 'version': 1, 'blocks': 'invalid'})
    result, http_status = operation_failure(caught.value)
    assert http_status == status and result['error']['code'] == reason
    assert result['error']['details'] == {'code': reason, 'path': path}
    value = receipts.receipt('research_post_save', None, {}, uuid4(), code=result['error']['code'])
    assert value['status'] == 'failed' and value['code'] == reason
    assert not ({'saved', 'target', 'details', 'arguments'} & value.keys())
    assert 'private body' not in json.dumps(result) + json.dumps(value)


def test_unknown_domain_error_fails_closed_without_copying_private_details():
    from app.research_api import operation_failure
    result, status = operation_failure(ResearchError('future_internal', 'private message', 422,
                                                    {'code': 'future_internal', 'private': 'private detail'}))
    assert status == 503 and result == {'error': {'code': 'not_ready', 'message': 'Research operation failed'}}
    value = receipts.receipt('research_post_save', None, {}, uuid4(), code=result['error']['code'])
    assert value['status'] == 'failed' and value['code'] == 'not_ready'


def test_pydantic_input_error_keeps_422_without_raw_input():
    from pydantic import ValidationError
    from app.post_proposals import MarkdownInput
    from app.research_api import operation_failure
    with pytest.raises(ValidationError) as caught:
        MarkdownInput.model_validate({'format': 'private-invalid-format', 'text': 'private raw body'})
    result, status = operation_failure(caught.value)
    assert status == 422 and result == {'error': {'code': 'validation_error', 'message': 'Research operation failed'}}



def test_receipt_uses_validated_api_result_and_never_arguments_or_forged_saved():
    arguments = {'title': 'Document', 'content': 'private raw text', 'mutationId': str(uuid4())}
    result = save_result(arguments=arguments)
    value = receipts.receipt('research_document_save', result, arguments, uuid4())
    assert value['saved'] == result['saved'] and 'private raw text' not in json.dumps(value)
    forged = deepcopy(result); forged['saved']['versionId'] = str(uuid4())
    with pytest.raises(ResearchError): receipts.receipt('research_document_save', forged, arguments, uuid4())
