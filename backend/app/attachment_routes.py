"""HTTP routes of attachments (#106): the owner's screens and the binary transfers of access tokens (PAT).

The transfer endpoints are async and take the database only inside short steps on worker threads.
"""
import logging
import uuid

from fastapi import Request
from sqlalchemy.exc import SQLAlchemyError
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from . import attachment_files as files
from . import attachments
from .attachment_transfer import Download, receive
from .research import Input, ResearchError, fail, parse_id
from .research_credentials import reject_token_input

log = logging.getLogger('hosting')


def register(app, authorized, sessions, settings, response, write):
    root = settings.base_path + '/api/research'
    service = app.state.attachments

    def cleaned(result, identity=None):
        """Objects are deleted after the answer is out."""
        result.background = BackgroundTask(attachments.sweep, service, sessions, run_in_threadpool, identity=identity)
        return result

    async def upload(request, material, access, note=None):
        def admit():
            with access() as store:
                attachments.require_enabled(store)
                store.owned_item(material, 'material', active=True)
                return store.owner

        # Everything that can be refused is refused before the body is read.
        owner = await run_in_threadpool(admit)
        given = request.headers
        if not given.get('idempotency-key'):
            fail('validation_error', 'Idempotency-Key is required', 422)
        key = parse_id(given['idempotency-key'])
        if given.get('content-type', '').split(';')[0].strip().lower() != files.MIME:
            files.not_pdf()
        name, source = files.file_name(given.get('x-attachment-name')), files.source(given.get('x-attachment-source'))
        reject_token_input([name, source])
        declared = files.declared_size(given.get('content-length'))
        async with service.uploads.hold(owner):
            spool = await receive(request, declared, service.spool)
            try:
                wanted = attachments.Upload(material, key, name, source, spool.size, spool.hash.hexdigest())
                result = await attachments.store_upload(service, access, sessions, wanted, spool, run_in_threadpool, note)
            finally:
                spool.stream.close()
        return cleaned(response(result, 201))

    def readable(store, identity):
        attachments.require_enabled(store)
        return store.owner, attachments.owned(store, identity)

    @app.get(root + '/materials/{material}/attachments')
    def listing(material: uuid.UUID, request: Request):
        with authorized(request) as store:
            return response(attachments.listing(store, material))

    @app.post(root + '/materials/{material}/attachments')
    async def create(material: uuid.UUID, request: Request):
        return await upload(request, material, lambda key=None: authorized(request, True))

    @app.get(root + '/attachments')
    def states(ids: str, request: Request):
        with authorized(request) as store:
            return response(attachments.states(store, ids))

    @app.get(root + '/attachments/{identity}/file')
    async def file(identity: uuid.UUID, request: Request):
        def read():
            with authorized(request) as store:
                return readable(store, identity)
        return Download(service, *await run_in_threadpool(read))

    @app.delete(root + '/attachments/{identity}')
    def remove(identity: uuid.UUID, body: dict, request: Request):
        with authorized(request, True) as store:
            result = write(store, request, Input, body, lambda parsed: attachments.remove(store, identity))
        return cleaned(result, identity)

    # Access tokens ---------------------------------------------------------------

    def principal(request):
        from . import research_api_budget as budget
        from . import research_pats as pats
        from .research_api import bearer
        if not app.state.research_agent_api_enabled:
            fail('not_found', 'Not found', 404)
        token = bearer(request)
        with budget.authorization():
            return token, pats.observe(sessions, token)

    def audited(db, holder, operation, status, summary):
        from .pat_models import PatAudit
        db.add(PatAudit(id=uuid.uuid4(), owner_id=holder.owner, credential_id=holder.credential, operation=operation,
                        status=status, summary=summary))

    async def with_audit(holder, operation, action):
        """A failed transfer leaves its code in the token's audit, like a failed JSON operation."""
        try:
            return await action
        except ResearchError as error:
            await settle(holder, operation, 'failed', {'code': error.code})
            raise

    async def settle(holder, operation, status, summary):
        def record():
            with sessions.begin() as db:
                audited(db, holder, operation, status, summary)
        try:
            await run_in_threadpool(record)
        except SQLAlchemyError:
            log.warning('Attachment audit could not be written')

    @app.post(root + '/agent/v1/materials/{material}/attachments')
    async def agent_create(material: uuid.UUID, request: Request):
        from .pat_calls import transaction
        token, holder = await run_in_threadpool(principal, request)

        def access(key=None):
            return transaction(app, sessions, holder, token, 'research_attachments', key)

        def note(store, result):
            audited(store.db, holder, 'research_attachment_upload', 'succeeded', {
                'target': {'type': 'attachment', 'id': result['id'], 'version': result['version']}})
        return await with_audit(holder, 'research_attachment_upload', upload(request, material, access, note))

    @app.get(root + '/agent/v1/attachments/{identity}/file')
    async def agent_file(identity: uuid.UUID, request: Request):
        from .pat_calls import transaction
        token, holder = await run_in_threadpool(principal, request)

        def read():
            with transaction(app, sessions, holder, token, 'research_attachments') as store:
                owner, row = readable(store, identity)
                return owner, row, {'type': 'attachment', 'id': str(row.id), 'version': row.version}
        operation = 'research_attachment_download'
        owner, row, target = await with_audit(holder, operation, run_in_threadpool(read))

        async def report(code):  # Only the end of the transfer tells whether the agent got the file.
            await settle(holder, operation, 'failed' if code else 'succeeded', {'target': target, **({'code': code} if code else {})})
        return Download(service, owner, row, checksum=True, report=report)
