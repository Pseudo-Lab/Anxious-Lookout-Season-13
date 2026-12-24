"""Validate API mutation results before producing a successful research receipt.

Shared by API dispatch and idempotent responses. This is structural evidence
from trusted serializers, not proof of commit or permission
derived from a model-supplied saved link. No DB or network operations occur here.
"""
from datetime import datetime
from uuid import UUID


def require(condition):
    if not condition:
        raise ValueError('invalid_mutation_result')


def identity(value):
    require(isinstance(value, str) and str(UUID(value)) == value)
    return value


def positive(value):
    require(type(value) is int and value > 0)
    return value


def timestamp(value):
    require(isinstance(value, str))
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    require(result.tzinfo is not None)
    return result


def text(value, maximum, *, nonempty=False):
    require(isinstance(value, str) and len(value) <= maximum and '\x00' not in value)
    value.encode('utf-8')
    require(not nonempty or bool(value.strip()))
    return value


def common(value):
    require(isinstance(value, dict) and 'error' not in value)
    identity(value['id'])
    positive(value['version'])


def provenance(version):
    # Author columns remain server-assigned in storage, but are not transport
    # evidence. Old cached results are projected before receipt validation.
    require('author' not in version)


def snapshot(value, kind):
    common(value)
    require(value['archived'] is False)
    if kind != 'material':
        require('publication' in value and (value['publication'] is None or isinstance(value['publication'], dict)))
    timestamp(value['createdAt'])
    timestamp(value['updatedAt'])
    version = value['latestVersion']
    require(isinstance(version, dict))
    identity(version['id'])
    positive(version['number'])
    require(value['version'] >= version['number'])
    timestamp(version['createdAt'])
    provenance(version)
    if kind == 'post':
        from .posts import PostText
        from .post_blocks import text_projection, format_summary, LEGACY_FORMAT_SUMMARY
        require(version['postId'] == value['id'])
        PostText.model_validate({key: version[key] for key in PostText.model_fields})
        text(version['title'], 300, nonempty=True)
        text(version['slug'], 100, nonempty=True)
        require(version['textProjection'] == text_projection(version['content']))
        require(type(version['formatSummary']['lossy']) is bool)
        if 'formatChanges' in value:
            require(version['formatSummary'] == format_summary(version['content']))
            require(value['formatChanges'] is None or isinstance(value['formatChanges'], list))
        else:
            # Idempotent result stored before #107: fixed summary, no formatChanges.
            require(version['formatSummary'] == LEGACY_FORMAT_SUMMARY)
        text(version['markdownProjection'], 10_000_000)
        for key in ('documentIds', 'materialIds'):
            require(isinstance(version[key], list))
            require(len(version[key]) == len({identity(item) for item in version[key]}))
        require(version['coverImageId'] is None or identity(version['coverImageId']))
        sources = version['materialSources']
        require(isinstance(sources, list) and len(sources) == len(version['materialIds']))
        for source, material in zip(sources, version['materialIds']):
            require(isinstance(source, dict) and source['materialId'] == material)
            require(isinstance(source['documentIds'], list))
            for document in source['documentIds']:
                require(identity(document) in version['documentIds'])
        require(isinstance(version['conversionWarnings'], list))
        for warning in version['conversionWarnings']:
            require(isinstance(warning, dict) and set(warning) == {'code'}
                    and warning['code'] == 'code_language_downgraded')
        require(isinstance(value['author'], dict))
        text(value['author']['login'], 100, nonempty=True)
        title = version['title']
    else:
        from .research import MaterialInput, DocumentInput
        require(value['type'] == kind)
        model = MaterialInput if kind == 'material' else DocumentInput
        # summary/bibliography are absent only from idempotent results stored before #105.
        added = {'summary', 'bibliography'}
        model.model_validate({key: value[key] for key in model.model_fields if key not in added or key in value})
        title = text(value['title'], 300, nonempty=True)
        require(title == title.strip())
    require(type(value.get('versionCreated', True)) is bool)
    summary = value['saved']
    require(isinstance(summary, dict) and set(summary) == {
        'resourceType', 'id', 'title', 'versionId', 'versionNumber', 'destination'})
    require(summary['resourceType'] == kind and summary['id'] == value['id'] and summary['title'] == title)
    identity(summary['id'])
    identity(summary['versionId'])
    positive(summary['versionNumber'])
    require(summary['versionId'] == version['id'] and summary['versionNumber'] == version['number'])
    require(summary['destination'] == {'path': '/write/' if kind == 'post' else f'/research/{kind}/',
                                      'resourceId': value['id'], 'versionId': version['id']})


def relation(value):
    common(value)
    timestamp(value['createdAt'])
    timestamp(value['updatedAt'])
    text(value['kind'], 80, nonempty=True)
    require(value['kind'] == value['kind'].strip())
    text(value['description'], 4000)
    require(type(value['directed']) is bool and 'saved' not in value)
    if 'kindKnown' not in value:
        # Idempotent result stored before #105: the old shape has neither field.
        require('evidence' not in value)
        value = {**value, 'evidence': []}
    else:
        from .relation_kinds import known
        require(value['kindKnown'] is known(value['kind']))
    require(isinstance(value['evidence'], list) and len(value['evidence']) <= 20)
    ends = {value['source']['id'], value['target']['id']}
    for entry in value['evidence']:
        # attachment is absent only from idempotent results stored before #106.
        require(isinstance(entry, dict) and set(entry) - {'attachment'} == {'itemId', 'versionId', 'versionNumber', 'locator', 'quote'})
        require(identity(entry['itemId']) in ends)
        identity(entry['versionId'])
        positive(entry['versionNumber'])
        point = entry.get('attachment')
        require(entry['locator'] is not None or entry['quote'] is not None or point is not None)
        if point is not None:
            require(set(point) == {'id', 'page', 'fileName', 'version', 'deleted'} and type(point['deleted']) is bool)
            require(1 <= positive(point['page']) <= 5000 and positive(point['version']))
            identity(point['id'])
            text(point['fileName'], 200, nonempty=True)
        require(entry['locator'] is None or text(entry['locator'], 100, nonempty=True))
        require(entry['quote'] is None or text(entry['quote'], 500, nonempty=True))
    for endpoint in (value['source'], value['target']):
        require(isinstance(endpoint, dict) and endpoint['type'] in {'material', 'document'})
        identity(endpoint['id'])
        text(endpoint['title'], 300, nonempty=True)
    require(value['source']['id'] != value['target']['id'])


def comment(value):
    """#137: a comment write. A retry answers with the comment as it is now, so only its shape and id are evidence."""
    common(value)
    identity(value['postId'])
    timestamp(value['createdAt'])
    timestamp(value['updatedAt'])
    text(value['body'], 2000, nonempty=True)
    require(value['state'] in {'open', 'resolved'} and (value['resolved'] is not None) == (value['state'] == 'resolved'))
    require(value['position']['state'] in {'same', 'changed', 'missing'} and isinstance(value['replies'], list))
    for reply in value['replies']:
        identity(reply['id'])
        require(reply['author'] in {'human', 'agent'} and text(reply['body'], 2000, nonempty=True))


def success(name, value, arguments=None):
    """Return False for malformed or mismatched evidence; never infer a save.

    Without arguments validate the full response shape and internal ID relations.
    With arguments also check the normalized target/CAS/payload relationships.
    """
    try:
        from .research_tools import TOOLS
        require(name in TOOLS and 'mutationId' in TOOLS[name][0].model_fields)
        body = TOOLS[name][0].model_validate(arguments) if arguments is not None else None
        created = True  # Only a post, document or material save may leave its version as it was (#141).
        if name == 'research_archive':
            common(value)
            require(set(value) == {'id', 'archived', 'version'} and value['archived'] is True)
        elif name.startswith('research_post_comment_'):
            comment(value)
            require(body is None or value['id'] == str(UUID(body.commentId)))
            return True
        elif name == 'research_attachment_text_save':
            common(value)
            require(set(value) == {'id', 'version', 'savedPages', 'textPages', 'pageCount'})
            require(positive(value['savedPages']) <= positive(value['textPages']) <= 5000)
            require(value['pageCount'] is None or value['textPages'] <= positive(value['pageCount']) <= 5000)
            require(body is None or (value['id'] == str(UUID(body.attachmentId)) and value['savedPages'] == len(body.pages)))
            return True
        elif name.startswith('research_relation_'):
            relation(value)
            if name.endswith('_save'):
                require(value['version'] == 1)
            if body is not None:
                from .relation_kinds import DIRECTED
                require(value['kind'] == body.kind and value['description'] == body.description)
                if 'kindKnown' not in value:
                    require(body.directed is None or value['directed'] is body.directed)
                else:
                    require(value['kindKnown'] is True and value['directed'] is DIRECTED[body.kind])
                if body.evidence is not None and 'kindKnown' in value:
                    def point(entry):
                        given = entry.get('attachment')
                        return (given['id'], given['page']) if given else None
                    require([(entry['itemId'], entry['versionId'], entry['locator'], entry['quote'], point(entry)) for entry in value['evidence']]
                            == [(entry.itemId, entry.versionId, entry.locator, entry.quote, entry.point()) for entry in body.evidence])
                if name.endswith('_save'):
                    endpoints = [(entry['type'], entry['id']) for entry in (value['source'], value['target'])]
                    expected = [(entry.type, entry.id) for entry in (body.source, body.target)]
                    require(endpoints == expected if value['directed'] else sorted(endpoints) == sorted(expected))
        else:
            kind = name.split('_')[1]
            snapshot(value, kind)
            target = getattr(body, 'postId', None) if kind == 'post' else getattr(body, 'id', None)
            # Absent only from idempotent results stored before #141, when every save made a version.
            created = value.get('versionCreated', True)
            if name.endswith('_save') and target is None and (body is not None or kind != 'post'):
                require(created and value['version'] == 1 and value['latestVersion']['number'] == 1)
            if kind == 'post' and not created:
                require(value['formatChanges'] == [])
            if body is not None:
                saved_title = value['latestVersion']['title'] if kind == 'post' else value['title']
                require(saved_title == body.title)
                if kind != 'post':
                    require(value['content'] == body.content)
                if kind != 'post' and 'summary' in body.model_fields_set:
                    require(value['summary'] == body.summary)
                if kind == 'material':
                    require(value['sourceUrl'] == body.sourceUrl and value['contentKind'] == body.contentKind)
                    require(timestamp(value['collectedAt']) == timestamp(body.collectedAt))
                    if 'bibliography' in body.model_fields_set:
                        require(value['bibliography'] == (body.bibliography.stored() if body.bibliography else None))
                if kind == 'post':
                    for key in ('description', 'tags', 'coverImageId', 'documentIds'):
                        require(value['latestVersion'][key] == getattr(body, key))
                    if body.materialIds is not None:
                        require(value['latestVersion']['materialIds'] == body.materialIds)
                    if body.postId and body.slug:
                        require(value['latestVersion']['slug'] == body.slug)
                if target is not None:
                    require(value['id'] == str(UUID(target)))
        if body is not None:
            expected = getattr(body, 'expectedVersion', None)
            if expected is not None:
                require(value['version'] == expected + created)
            if hasattr(body, 'id'):
                require(value['id'] == str(UUID(body.id)))
        return True
    except Exception:
        return False


def failure(value, codes):
    try:
        require(isinstance(value, dict) and set(value) == {'error'})
        error = value['error']
        require(isinstance(error, dict) and {'code', 'message'} <= set(error) <= {'code', 'message', 'details'})
        require(isinstance(error['code'], str) and error['code'] in codes)
        text(error['message'], 1000, nonempty=True)
        require('details' not in error or isinstance(error['details'], dict))
        return True
    except Exception:
        return False
