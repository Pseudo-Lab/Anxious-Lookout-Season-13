"""Server-owned safe receipts of agent research calls (PAT audit summaries); never from client input."""
from datetime import datetime, timezone
import uuid

from .research import fail, stamp
from .research_credentials import redact
from .research_results import success
from .research_tools import TOOLS

MUTATIONS = frozenset(name for name, (model, _) in TOOLS.items() if 'mutationId' in model.model_fields)
ERRORS = frozenset({'validation_error', 'conflict', 'not_found', 'forbidden', 'idempotency_conflict',
    'storage_quota_exceeded', 'content_limit_exceeded', 'payload_too_large', 'duplicate',
    'unsupported_content', 'invalid_block_document', 'unsupported_schema_version',
    'research_token_expired', 'research_turn_inactive', 'research_authorization_stale', 'not_ready',
    'formatting_would_be_lost', 'attachments_disabled', 'attachment_text_capacity_reached'})


def receipt(name, result, arguments, request_id, *, code=None):
    if name not in TOOLS or (code is not None and code not in ERRORS):
        raise ValueError('Invalid receipt category')
    value = {'id': str(uuid.uuid4()), 'requestId': str(request_id), 'operation': name,
             'status': 'failed' if code else 'succeeded', 'at': stamp(datetime.now(timezone.utc))}
    if code:
        return {**value, 'code': code}
    if name in MUTATIONS:
        if not success(name, result, arguments):
            fail('not_ready', 'Research API could not validate its result', 503)
        if 'saved' in result:
            value['saved'] = redact(result['saved'])
        else:
            value['target'] = {'type': 'relation' if name.startswith('research_relation_') else 'post_comment'
                               if name.startswith('research_post_comment_') else 'attachment'
                               if name.startswith('research_attachment_') else arguments['type'],
                               'id': result['id'], 'version': result['version']}
    else:
        target = {key: arguments[key] for key in ('type', 'id', 'versionId', 'postId', 'draftId', 'materialId', 'attachmentId')
                  if key in arguments and arguments[key] is not None}
        # Do not copy arbitrary strings from even a failed/forged lookup into history.
        for key, item in target.items():
            if key == 'type':
                if item not in {'material', 'document', 'post', 'relation'}:
                    raise ValueError('Invalid receipt target')
            else:
                target[key] = str(uuid.UUID(item))
        value['target'] = target
        # anchorVersion: the version a comment read was about, which may be older than the latest (#139).
        latest = (result.get('anchorVersion') or result.get('latestVersion')) if isinstance(result, dict) else None
        if isinstance(latest, dict) and isinstance(latest.get('id'), str):
            value['target']['versionId'] = str(uuid.UUID(latest['id']))
        if isinstance(result, dict) and type(result.get('version')) is int and result['version'] > 0:
            value['target']['version'] = result['version']
        if isinstance(result, dict) and isinstance(result.get('items'), list):
            value['count'] = len(result['items'])
    return value
