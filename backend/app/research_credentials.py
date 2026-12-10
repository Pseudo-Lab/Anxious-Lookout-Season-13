"""Credential text handling shared by the research API: redaction, refusal as content, the API flag.

PAT authority lives in research_pats. The chatbot's turn grants (rturn1.) are gone since #124; their
well-formed text is still masked, so a pasted old grant never echoes back or gets stored.
"""
import os
import re

from .research import fail

TOKEN = re.compile(r'rturn1\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}')
PAT_TOKEN = re.compile(r'rpat1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}')
CREDENTIAL_TOKEN = re.compile('(?:' + TOKEN.pattern + '|' + PAT_TOKEN.pattern + ')')


def enabled(name='RESEARCH_AGENT_API_ENABLE'):
    value = os.getenv(name, 'false')
    if value not in {'true', 'false'}:
        raise ValueError(name + ' must be true or false')
    return value == 'true'


def redact(value):
    """Also mask retired well-formed tokens when only their hashes remain."""
    if isinstance(value, str):
        return CREDENTIAL_TOKEN.sub('[REDACTED]', value)
    if isinstance(value, dict):
        return {redact(key): redact(item) for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item) for item in value]
    return value


def reject_token_input(value):
    if redact(value) != value:
        fail('validation_error', 'Credential text is not accepted as research content', 422)
