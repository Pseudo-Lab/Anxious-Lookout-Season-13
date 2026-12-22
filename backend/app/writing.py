"""Owner drafts; an explicit atomic commit creates the content version (#124: Codex proposals removed)."""
from datetime import datetime, timezone
from uuid import UUID
from pydantic import Field, model_validator
from sqlalchemy import select, text
from fastapi import Request

from .research import Input, DocumentInput, DocumentChange, Summarized, fail, parse_id, stamp, page_query, encode_cursor
from .research_models import DocumentDraft, ContentVersion


class DraftText(Input):
    title: str = Field(max_length=300)
    content: str = Field(max_length=200000)


class DraftCreate(DraftText):
    documentId: str | None = None
    baseDocumentVersion: int | None = Field(default=None, ge=1)
    baseVersionId: str | None = None

    @model_validator(mode='after')
    def base(self):
        if self.documentId is None:
            if self.baseDocumentVersion is not None or self.baseVersionId is not None:
                raise ValueError('New drafts have no base')
        elif self.baseDocumentVersion is None or self.baseVersionId is None:
            raise ValueError('Existing documents require a base')
        return self


class DraftExpected(Input):
    expectedDraftRevision: int = Field(ge=1)


class DraftChange(DraftText, DraftExpected):
    pass


class DraftCommit(DraftExpected, Summarized):
    # summary (#105): omitted = carry the document's latest value; drafts themselves hold none.
    expectedVersion: int | None = Field(default=None, ge=1)
    resolvedBaseVersionId: str | None = None


def ready(store):
    if store.db.execute(text('SELECT version_num FROM research.alembic_version')).scalar_one() not in {'0005_writing', '0006_posts', '0007_post_blocks', '0008_version_authors', '0009_research_pats', '0010_research_wiki', '0011_ui_feedback', '0012_remove_chatbot', '0013_post_comments'}:
        fail('not_ready', 'Writing schema is not ready', 503)


def conflict(reason):
    fail('conflict', 'The draft, proposal or document changed; compare before retrying', 409, {'reason': reason})


def expect_document(row, expected):
    if row.version != expected: conflict('document_version')


def active_document(store, identity):
    row = store.owned_item(identity, 'document', lock=True)
    if row.archived:
        conflict('archived')
    return row


def head(store, item):
    return store.db.scalar(select(ContentVersion).where(ContentVersion.item_id == item.id,
        ContentVersion.owner_id == store.owner, ContentVersion.number == item.content_number))


def draft_value(row, content=True):
    result = {'id': str(row.id), 'documentId': str(row.document_id) if row.document_id else None,
        'revision': row.revision, 'baseDocumentVersion': row.base_document_version,
        'baseVersionId': str(row.base_version_id) if row.base_version_id else None,
        'title': row.title, 'updatedAt': stamp(row.updated_at), 'state': row.state}
    if content: result['content'] = row.content
    return result


def draft(store, identity):
    row = store.db.scalar(select(DocumentDraft).where(DocumentDraft.id == parse_id(identity),
        DocumentDraft.owner_id == store.owner).with_for_update())
    if row is None: fail('not_found', 'Not found', 404)
    return row


def current_draft(store, document_id):
    return store.db.scalar(select(DocumentDraft).where(DocumentDraft.document_id == document_id,
        DocumentDraft.owner_id == store.owner, DocumentDraft.state == 'active').with_for_update())


def check_draft(row, revision):
    if row.state != 'active': conflict('draft_closed')
    if row.revision != revision: conflict('draft_revision')


def finish_draft(row, state):
    row.state = state
    row.revision += 1
    row.updated_at = datetime.now(timezone.utc)


def create_draft(store, body):
    ready(store); store.graph_lock()
    if body.documentId is not None:
        item = active_document(store, body.documentId)
        if current_draft(store, item.id): conflict('active_draft_exists')
        expect_document(item, body.baseDocumentVersion)
        if head(store, item).id != parse_id(body.baseVersionId): conflict('base_changed')
    row = DocumentDraft(owner_id=store.owner, document_id=parse_id(body.documentId) if body.documentId else None,
        base_document_version=body.baseDocumentVersion, base_version_id=parse_id(body.baseVersionId) if body.baseVersionId else None,
        title=body.title, content=body.content)
    store.db.add(row); store.db.flush()
    return draft_value(row)


def change_draft(store, identity, body, discard=False):
    ready(store); store.graph_lock()
    row = draft(store, identity)
    check_draft(row, body.expectedDraftRevision)
    if discard:
        finish_draft(row, 'discarded')
    else:
        if row.document_id: active_document(store, row.document_id)
        row.title, row.content = body.title, body.content
        row.revision += 1
        row.updated_at = datetime.now(timezone.utc)
    store.db.flush()
    return draft_value(row)


def commit_draft(store, identity, body):
    ready(store); store.graph_lock()
    row = draft(store, identity)
    check_draft(row, body.expectedDraftRevision)
    content = DocumentInput(title=row.title, content=row.content,
                            **({'summary': body.summary} if 'summary' in body.model_fields_set else {}))
    if row.document_id:
        item = active_document(store, row.document_id)
        expect_document(item, body.expectedVersion)
        latest = head(store, item)
        if item.version != row.base_document_version or latest.id != row.base_version_id:
            if body.resolvedBaseVersionId is None or parse_id(body.resolvedBaseVersionId) != latest.id: conflict('base_changed')
        elif body.resolvedBaseVersionId is not None and parse_id(body.resolvedBaseVersionId) != latest.id:
            conflict('base_changed')
        result = store.change_item(item.id, 'document', DocumentChange(**content.model_dump(exclude_unset=True), expectedVersion=item.version))
    else:
        if body.expectedVersion is not None or body.resolvedBaseVersionId is not None:
            fail('validation_error', 'New drafts have no document base', 422)
        result = store.create_item('document', content)
        row.document_id = parse_id(result['id'])
        row.base_document_version = result['version']
        row.base_version_id = parse_id(result['latestVersion']['id'])
    finish_draft(row, 'committed'); store.db.flush()
    return {'draft': draft_value(row), 'document': result}


def listing(store, model, query, serialize, limit, cursor):
    rows = store.db.scalars(page_query(query, model, limit, cursor)).all()
    return {'items': [serialize(row, content=False) for row in rows[:limit]],
            'nextCursor': encode_cursor(rows[limit-1]) if len(rows)>limit else None}


def register_writing(app, authorized, settings, response, write):
    root = settings.base_path + '/api/research'

    @app.post(root + '/document-drafts')
    def create(body: dict, request: Request):
        with authorized(request, True) as store:
            ready(store)
            return write(store, request, DraftCreate, body, lambda parsed: create_draft(store, parsed), 201)

    @app.get(root + '/document-drafts')
    def drafts(request: Request, limit: int = 30, cursor: str | None = None):
        with authorized(request) as store:
            ready(store)
            query = select(DocumentDraft).where(DocumentDraft.owner_id == store.owner, DocumentDraft.state == 'active')
            return response(listing(store, DocumentDraft, query, draft_value, limit, cursor))

    @app.get(root + '/document-drafts/{identity}')
    def get(identity: UUID, request: Request):
        with authorized(request) as store:
            ready(store)
            return response(draft_value(draft(store, identity)))

    @app.get(root + '/documents/{identity}/draft')
    def for_document(identity: UUID, request: Request):
        with authorized(request) as store:
            ready(store)
            store.owned_item(identity, 'document')
            row = current_draft(store, identity)
            return response({'draft': draft_value(row) if row else None})

    @app.put(root + '/document-drafts/{identity}')
    def update(identity: UUID, body: dict, request: Request):
        with authorized(request, True) as store:
            ready(store)
            return write(store, request, DraftChange, body, lambda parsed: change_draft(store, identity, parsed))

    @app.delete(root + '/document-drafts/{identity}')
    def discard_draft(identity: UUID, body: dict, request: Request):
        with authorized(request, True) as store:
            ready(store)
            return write(store, request, DraftExpected, body, lambda parsed: change_draft(store, identity, parsed, True))

    @app.post(root + '/document-drafts/{identity}/commit')
    def commit(identity: UUID, body: dict, request: Request):
        with authorized(request, True) as store:
            ready(store)
            return write(store, request, DraftCommit, body, lambda parsed: commit_draft(store, identity, parsed))
