"""Attachments of a material (#106): upload order, versions, capacity, cleanup, page texts and page references.

An upload is three short transactions around a transfer that holds no database connection:
reserve (the ledger row and its share of the total capacity) -> PUT -> finish (the attachment itself).
Only the attempt that owns the reservation can finish it, and only a row that is still `reserved`, so an upload that
lost its reservation to a retry or to the cleanup creates nothing. Lock order: account, request key, credential,
owner graph, service-wide capacity.
"""
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hmac
import logging
import os
from pathlib import Path
import uuid

from pydantic import Field
from sqlalchemy import delete, func, or_, select, text, update
from sqlalchemy.exc import SQLAlchemyError

from . import attachment_files as files
from .attachment_models import Attachment, AttachmentObject, AttachmentPage
from .attachment_refs import PAGE_LIMIT
from .attachment_store import (StoreRefused, StoreUnavailable, TEXT_TOTAL_BYTES, TOTAL_BYTES, byte_limit,
                               configured_store)
from .attachment_transfer import Slots, busy, unavailable
from .research import (Input, ResearchError, encode_cursor, fail, mutation_fingerprint, mutation_lock, page_query,
                       parse_id, stamp)
from .research_models import Idempotency

log = logging.getLogger('hosting')
LIVE_LIMIT = 200
ATTEMPT = timedelta(minutes=2)  # Longer than the store's whole PUT limit plus the final transaction.
RESERVED = timedelta(hours=1)
SWEEP = 3
OBJECT_LOCK, TEXT_LOCK = (106, 1), (106, 2)
PAGE_TEXT, TOTAL_TEXT, SAVE_PAGES, READ_PAGES, READ_TEXT = 50_000, 5_000_000, 200, 50, 400_000


def now():
    return datetime.now(timezone.utc)


@dataclass(frozen=True)
class Upload:
    """What the client asked for, once the body is on disk and checked."""
    material: uuid.UUID
    key: uuid.UUID
    file_name: str
    source: str | None
    size: int
    sha256: str

    def fingerprint(self):
        return mutation_fingerprint('attachment-upload', {'material': str(self.material), 'fileName': self.file_name,
                                                          'source': self.source, 'sha256': self.sha256})


@dataclass(frozen=True)
class Reservation:
    id: uuid.UUID
    attempt: int


class Attachments:
    def __init__(self, store=None, *, total=TOTAL_BYTES, text_total=TEXT_TOTAL_BYTES, spool=None):
        self.store, self.total, self.text_total, self.spool = store, total, text_total, spool
        self.uploads, self.downloads = Slots(3, 2), Slots(6, 3)

    @classmethod
    def load(cls):
        spool = os.getenv('ATTACHMENT_SPOOL_DIR') or None
        if spool and not (Path(spool).is_absolute() and os.access(spool, os.W_OK | os.X_OK) and Path(spool).is_dir()):
            raise ValueError('ATTACHMENT_SPOOL_DIR must be a writable directory')
        return cls(configured_store(), total=byte_limit('ATTACHMENT_TOTAL_BYTES', TOTAL_BYTES),
                   text_total=byte_limit('ATTACHMENT_TEXT_TOTAL_BYTES', TEXT_TOTAL_BYTES), spool=spool)


# State -------------------------------------------------------------------------

def migrated(store):
    from .research_schema_contract import since
    return since(store.db.execute(text('SELECT version_num FROM research.alembic_version')).scalar_one(),
                 '0014_material_attachments')


def disabled():
    fail('attachments_disabled', 'Attachments are not available', 409)


def require_schema(store):
    if not migrated(store):
        disabled()


def enabled(store):
    return store.attachments is not None and store.attachments.store is not None and migrated(store)


def require_enabled(store):
    if not enabled(store):
        disabled()


def missing():
    fail('not_found', 'Not found', 404)


def service_lock(store, lock):
    store.db.execute(text('SELECT pg_advisory_xact_lock(:space, :lock)'), {'space': lock[0], 'lock': lock[1]})


# Reading -----------------------------------------------------------------------

def value(row, latest):
    return {'id': str(row.id), 'materialId': str(row.material_id), 'fileName': row.file_name, 'version': row.version,
            'isLatest': latest, 'size': row.size, 'mimeType': files.MIME, 'sha256': row.sha256, 'source': row.source,
            'author': 'agent' if row.author_kind == 'pat' else 'human', 'createdAt': stamp(row.created_at)}


def agent_value(row, latest):
    return {**value(row, latest), 'textPages': row.text_pages, 'pageCount': row.page_count}


def latest_versions(store, rows):
    """{(material, name): highest live version} for these rows."""
    if not rows:
        return {}
    query = select(Attachment.material_id, Attachment.file_name, func.max(Attachment.version)).where(
        Attachment.owner_id == store.owner, Attachment.material_id.in_({row.material_id for row in rows}),
        Attachment.deleted_at.is_(None)).group_by(Attachment.material_id, Attachment.file_name)
    return {(material, name): version for material, name, version in store.db.execute(query)}


def is_latest(row, latest):
    return latest.get((row.material_id, row.file_name)) == row.version


def owned(store, identity, *, deleted=False, lock=False):
    query = select(Attachment).where(Attachment.id == parse_id(identity), Attachment.owner_id == store.owner)
    row = store.db.scalar(query.with_for_update() if lock else query)
    if row is None or (row.deleted_at is not None and not deleted):
        missing()
    return row


def grouped(rows):
    """Files of one name together, newest version first; the most recently uploaded name first."""
    groups = {}
    for row in sorted(rows, key=lambda row: (row.created_at, row.version, str(row.id)), reverse=True):
        groups.setdefault(row.file_name, []).append(row)
    return [row for group in groups.values() for row in sorted(group, key=lambda row: row.version, reverse=True)]


def listing(store, material):
    result = {'enabled': enabled(store), 'maxBytes': files.LIMIT, 'items': []}
    item = store.owned_item(material, 'material')
    if migrated(store):
        rows = grouped(store.db.scalars(select(Attachment).where(
            Attachment.owner_id == store.owner, Attachment.material_id == item.id, Attachment.deleted_at.is_(None))).all())
        latest = latest_versions(store, rows)
        result['items'] = [value(row, is_latest(row, latest)) for row in rows]
    return result


def by_ids(store, identities):
    """Rows, deleted ones included, of the caller's attachments; everything else is left out."""
    wanted = set()
    for identity in identities:
        try:
            wanted.add(uuid.UUID(str(identity)))
        except ValueError:
            continue
    if not wanted or not migrated(store):
        return {}
    return {str(row.id): row for row in store.db.scalars(
        select(Attachment).where(Attachment.owner_id == store.owner, Attachment.id.in_(wanted)))}


def states(store, ids):
    given = [part.strip() for part in ids.split(',')]
    if len(given) > 50:
        fail('validation_error', 'At most 50 attachments', 422)
    rows = by_ids(store, given)
    order = [str(row.id) for row in sorted(rows.values(), key=lambda row: str(row.id))]
    return {'enabled': enabled(store), 'items': [
        {'id': identity, 'materialId': str(rows[identity].material_id), 'fileName': rows[identity].file_name,
         'version': rows[identity].version, 'deleted': rows[identity].deleted_at is not None} for identity in order]}


# Uploading ---------------------------------------------------------------------

def same_content(store, upload):
    return store.db.scalar(select(Attachment).where(
        Attachment.owner_id == store.owner, Attachment.material_id == upload.material,
        Attachment.sha256 == upload.sha256, Attachment.deleted_at.is_(None)))


def require_room(store, upload):
    count = store.db.scalar(select(func.count()).select_from(Attachment).where(
        Attachment.owner_id == store.owner, Attachment.material_id == upload.material, Attachment.deleted_at.is_(None)))
    if count >= LIVE_LIMIT:
        fail('attachment_limit_exceeded', 'This material has the maximum number of attachments', 409, {'limit': LIVE_LIMIT})


def uploaded(store, row, created):
    return {**value(row, is_latest(row, latest_versions(store, [row]))), 'created': created}


def complete(store, upload, row, created):
    """The result of this key. Only the id is kept: a later deletion must not leave the name behind (#137)."""
    store.db.add(Idempotency(owner_id=store.owner, key=upload.key, fingerprint=upload.fingerprint(), status=201,
                             response={'id': str(row.id), 'created': created}))
    store.db.flush()
    return uploaded(store, row, created)


def locked(store, upload):
    """Lock the key and the owner's graph; an earlier result of the same request, or None."""
    store.db.execute(text('SELECT pg_advisory_xact_lock(:lock)'), {'lock': mutation_lock(store.owner, upload.key)})
    store.graph_lock()
    store.owned_item(upload.material, 'material', active=True)
    stored = store.db.get(Idempotency, (store.owner, upload.key))
    if stored is None:
        return None
    if not hmac.compare_digest(stored.fingerprint, upload.fingerprint()):
        fail('idempotency_conflict', 'This key was used for a different request', 409)
    return uploaded(store, owned(store, stored.response['id']), stored.response['created'])


def release_object(row):
    """Hand the object to the cleanup. Its size counts until it is really gone."""
    row.state, row.request_key, row.request_hash, row.busy_until, row.attempted_at = 'deleting', None, None, None, now()


def reserve(store, upload):
    """(finished result, None) or (None, Reservation to transfer)."""
    require_enabled(store)
    earlier = locked(store, upload)
    if earlier is not None:
        return earlier, None
    pending = store.db.scalar(select(AttachmentObject).where(
        AttachmentObject.owner_id == store.owner, AttachmentObject.request_key == upload.key).with_for_update())
    if pending is not None:
        if not hmac.compare_digest(pending.request_hash, upload.fingerprint()):
            fail('idempotency_conflict', 'This key was used for a different request', 409)
        if pending.busy_until is not None and pending.busy_until > now():
            busy()
    existing = same_content(store, upload)
    if existing is not None:
        if pending is not None:
            release_object(pending)
        return complete(store, upload, existing, False), None
    require_room(store, upload)
    if pending is None:
        service_lock(store, OBJECT_LOCK)
        used = store.db.scalar(select(func.coalesce(func.sum(AttachmentObject.size), 0)))
        if used + upload.size > store.attachments.total:
            fail('attachment_capacity_reached', 'Attachment storage is full', 409)
        pending = AttachmentObject(id=uuid.uuid4(), owner_id=store.owner, size=upload.size, state='reserved',
                                   request_key=upload.key, request_hash=upload.fingerprint(), attempt=0)
        store.db.add(pending)
    # A retry takes the reservation over: same object, same capacity, and the earlier attempt can no longer finish.
    pending.attempt += 1
    pending.attempted_at = now()
    pending.busy_until = pending.attempted_at + ATTEMPT
    store.db.flush()
    return None, Reservation(pending.id, pending.attempt)


def finish(store, upload, reservation):
    earlier = locked(store, upload)
    if earlier is not None:
        return earlier
    row = store.db.scalar(select(AttachmentObject).where(AttachmentObject.id == reservation.id).with_for_update())
    if row is None or row.state != 'reserved' or row.attempt != reservation.attempt:
        unavailable()
    existing = same_content(store, upload)
    if existing is not None:
        release_object(row)
        return complete(store, upload, existing, False)
    require_room(store, upload)
    version = store.db.scalar(select(func.coalesce(func.max(Attachment.version), 0)).where(
        Attachment.material_id == upload.material, Attachment.file_name == upload.file_name)) + 1
    row.state, row.request_key, row.request_hash, row.busy_until = 'stored', None, None, None
    author = store.author.columns()
    attachment = Attachment(id=row.id, owner_id=store.owner, material_id=upload.material, file_name=upload.file_name,
                            version=version, size=upload.size, sha256=upload.sha256, source=upload.source,
                            author_kind=author['author_kind'], author_credential_id=author['author_credential_id'],
                            author_name=author['author_name'], text_pages=0, text_characters=0, text_bytes=0,
                            created_at=now())
    store.db.add(attachment)
    store.db.flush()
    return complete(store, upload, attachment, True)


def settle(sessions, reservation, outcome):
    """End an attempt that did not finish. `unknown` keeps the reservation for a retry of the same key, `nothing`
    removes it (the store certainly has no object), `discard` hands the object to the cleanup."""
    mine = (AttachmentObject.id == reservation.id, AttachmentObject.attempt == reservation.attempt,
            AttachmentObject.state == 'reserved')
    with sessions.begin() as db:
        if outcome == 'unknown':
            db.execute(update(AttachmentObject).where(*mine).values(busy_until=None))
        elif outcome == 'nothing':
            db.execute(delete(AttachmentObject).where(*mine))
        else:
            db.execute(update(AttachmentObject).where(*mine).values(
                state='deleting', request_key=None, request_hash=None, busy_until=None, attempted_at=now()))


async def transfer(storage, reservation, spool):
    """PUT the spooled file; a retry first looks for the object an earlier attempt may have stored."""
    if reservation.attempt > 1:
        found = await storage.size(reservation.id)
        if found == spool.size:
            return
        if found is not None:
            raise StoreUnavailable('size')
    await storage.put(reservation.id, spool.stream, spool.size, spool.hash.hexdigest())


async def store_upload(service, access, sessions, upload, spool, run, note=None):
    """Reserve, transfer and finish. `access` opens a freshly authorized transaction, `run` leaves the event loop,
    and `note` records a finished result in the transaction that finished it."""
    def step(action, *arguments):
        with access(upload.key) as store:
            result = action(store, *arguments)
            done = result[0] if action is reserve else result
            if note is not None and done is not None:
                note(store, done)
            return result

    try:
        done, reservation = await run(step, reserve, upload)
    except ResearchError as error:
        if error.code != 'attachment_capacity_reached' or not await sweep(service, sessions, run):
            raise
        done, reservation = await run(step, reserve, upload)
    if done is not None:
        return done
    outcome = 'unknown'
    try:
        await transfer(service.store, reservation, spool)
        try:
            result = await run(step, finish, upload, reservation)
            outcome = None
            return result
        except ResearchError as error:
            # A definite refusal (rights, material, limit) ends this upload; anything else may be retried.
            if error.status < 500 and error.status != 429:
                outcome = 'discard'
            raise
    except StoreUnavailable as error:
        # After an unknown first attempt even a refusal proves nothing about the object.
        if isinstance(error, StoreRefused) and reservation.attempt == 1:
            outcome = 'nothing'
        log.warning('Attachment upload failed at the object store')
        unavailable()
    finally:
        if outcome is not None:
            try:
                await run(settle, sessions, reservation, outcome)
            except SQLAlchemyError:
                log.warning('Attachment reservation could not be settled')
            if outcome == 'discard':
                await sweep(service, sessions, run, identity=reservation.id)


# Deleting and cleanup ----------------------------------------------------------

def remove(store, identity):
    require_schema(store)
    store.graph_lock()
    row = owned(store, identity, deleted=True, lock=True)
    if row.deleted_at is None:
        row.deleted_at = now()
        row.text_pages = row.text_characters = row.text_bytes = 0
        store.db.execute(delete(AttachmentPage).where(AttachmentPage.attachment_id == row.id))
        ledger = store.db.get(AttachmentObject, row.id, with_for_update=True)
        if ledger is not None:
            release_object(ledger)
        store.db.flush()
    return {'id': str(row.id), 'deleted': True}


def claim(sessions, limit, identity=None):
    """Take objects to delete. One conditional UPDATE decides against a concurrent finish or another cleaner."""
    due = or_(AttachmentObject.state == 'deleting', (AttachmentObject.state == 'reserved')
              & (AttachmentObject.attempted_at < now() - RESERVED))
    query = select(AttachmentObject.id).where(due, or_(AttachmentObject.busy_until.is_(None), AttachmentObject.busy_until < now()))
    if identity is not None:
        query = query.where(AttachmentObject.id == identity)
    query = query.order_by(AttachmentObject.attempted_at).limit(limit).with_for_update(skip_locked=True)
    with sessions.begin() as db:
        ids = db.scalars(query).all()
        if ids:
            db.execute(update(AttachmentObject).where(AttachmentObject.id.in_(ids)).values(
                state='deleting', request_key=None, request_hash=None, attempted_at=now(), busy_until=now() + ATTEMPT))
        return ids


def forget(sessions, identity):
    with sessions.begin() as db:
        db.execute(delete(AttachmentObject).where(AttachmentObject.id == identity, AttachmentObject.state == 'deleting'))


async def sweep(service, sessions, run, *, limit=SWEEP, identity=None):
    """Delete due objects, then their ledger rows. A failed deletion keeps the row and its capacity.
    Without a store nothing happens, so a restored database never touches the live bucket."""
    removed = 0
    if service.store is None:
        return removed
    try:
        for found in await run(claim, sessions, limit, identity):
            try:
                await service.store.delete(found)
            except StoreUnavailable:
                log.warning('Attachment object could not be deleted')
                continue
            await run(forget, sessions, found)
            removed += 1
    except SQLAlchemyError:
        log.warning('Attachment cleanup could not use the database')
    return removed


# Agent operations --------------------------------------------------------------

class ListAttachments(Input):
    materialId: str | None = None
    withoutText: bool = False
    limit: int = Field(default=30, ge=1, le=100)
    cursor: str | None = None


class PageText(Input):
    page: int = Field(ge=1, le=PAGE_LIMIT, description='Position of the page in the PDF, from 1; not the printed page number.')
    text: str = Field(description='At most 50,000 characters. An empty string registers a page without text.')


class SaveText(Input):
    mutationId: str
    attachmentId: str
    pages: list[PageText] = Field(min_length=1, description='At most 200 pages and 1,048,576 bytes of JSON per call.')
    pageCount: int | None = Field(default=None, ge=1, le=PAGE_LIMIT, description='Number of pages of the whole PDF.')


class ReadText(Input):
    attachmentId: str
    fromPage: int = Field(default=1, ge=1, le=PAGE_LIMIT)
    toPage: int | None = Field(default=None, ge=1, le=PAGE_LIMIT, description='At most 50 pages; fromPage+19 when omitted.')


def limited(reason, message, limit):
    fail('content_limit_exceeded', message, 422, {'reason': reason, 'limit': limit})


def agent_listing(store, body):
    result = {'enabled': enabled(store), 'items': [], 'nextCursor': None}
    material = store.owned_item(body.materialId, 'material').id if body.materialId is not None else None
    if not migrated(store):
        return result
    query = select(Attachment).where(Attachment.owner_id == store.owner, Attachment.deleted_at.is_(None))
    if material is not None:
        query = query.where(Attachment.material_id == material)
    if body.withoutText:
        query = query.where(Attachment.text_pages == 0)
    rows = store.db.scalars(page_query(query, Attachment, body.limit, body.cursor, time_field='created_at')).all()
    latest = latest_versions(store, rows)
    result['items'] = [agent_value(row, is_latest(row, latest)) for row in rows[:body.limit]]
    if len(rows) > body.limit:
        result['nextCursor'] = encode_cursor(rows[body.limit - 1], time_field='created_at')
    return result


def text_state(row, saved):
    return {'id': str(row.id), 'version': row.version, 'savedPages': saved, 'textPages': row.text_pages, 'pageCount': row.page_count}


def save_text(store, body):
    given = {entry.page: entry.text for entry in body.pages}
    if len(body.pages) > SAVE_PAGES:
        limited('too_many_pages', 'Too many pages in one request', SAVE_PAGES)
    if len(given) != len(body.pages):
        fail('validation_error', 'A page may appear once in a request', 422)
    if any(len(content) > PAGE_TEXT for content in given.values()):
        limited('page_too_long', 'The text of a page is too long', PAGE_TEXT)
    store.graph_lock()
    row = owned(store, body.attachmentId, lock=True)
    mine = AttachmentPage.attachment_id == row.id
    replaced = store.db.execute(select(func.count(), func.coalesce(func.sum(func.length(AttachmentPage.text)), 0),
        func.coalesce(func.sum(func.octet_length(AttachmentPage.text)), 0)).where(mine, AttachmentPage.page.in_(given))).one()
    characters = row.text_characters - replaced[1] + sum(len(content) for content in given.values())
    size = row.text_bytes - replaced[2] + sum(len(content.encode()) for content in given.values())
    if characters > TOTAL_TEXT:
        limited('attachment_too_long', 'The text of this attachment is too long', TOTAL_TEXT)
    last = max(max(given), store.db.scalar(select(func.coalesce(func.max(AttachmentPage.page), 0)).where(mine)))
    count = body.pageCount if body.pageCount is not None else row.page_count
    if count is not None and count < last:
        fail('validation_error', 'pageCount is smaller than a registered page', 422)
    service_lock(store, TEXT_LOCK)
    used = store.db.scalar(select(func.coalesce(func.sum(Attachment.text_bytes), 0)))
    if used - row.text_bytes + size > (store.attachments.text_total if store.attachments else TEXT_TOTAL_BYTES):
        fail('attachment_text_capacity_reached', 'Attachment text storage is full', 409)
    store.db.execute(delete(AttachmentPage).where(mine, AttachmentPage.page.in_(given)))
    store.db.add_all([AttachmentPage(attachment_id=row.id, page=page, text=content) for page, content in given.items()])
    row.text_pages += len(given) - replaced[0]
    row.text_characters, row.text_bytes, row.page_count = characters, size, count
    store.db.flush()
    return text_state(row, len(given))


def read_text(store, body):
    last = body.toPage if body.toPage is not None else min(body.fromPage + 19, PAGE_LIMIT)
    if not 0 <= last - body.fromPage < READ_PAGES:
        fail('validation_error', 'At most 50 pages, in ascending order', 422)
    row = owned(store, body.attachmentId)
    mine = AttachmentPage.attachment_id == row.id
    lengths = store.db.execute(select(AttachmentPage.page, func.length(AttachmentPage.text)).where(
        mine, AttachmentPage.page >= body.fromPage, AttachmentPage.page <= last).order_by(AttachmentPage.page)).all()
    total, pages = 0, []
    for page, length in lengths:
        if pages and total + length > READ_TEXT:
            last = pages[-1]
            break
        pages.append(page)
        total += length
    found = store.db.execute(select(AttachmentPage.page, AttachmentPage.text).where(
        mine, AttachmentPage.page.in_(pages)).order_by(AttachmentPage.page)).all() if pages else []
    following = store.db.scalar(select(func.min(AttachmentPage.page)).where(mine, AttachmentPage.page > last))
    return {'id': str(row.id), 'fileName': row.file_name, 'version': row.version, 'textPages': row.text_pages,
            'pageCount': row.page_count, 'pages': [{'page': page, 'text': content} for page, content in found],
            'nextPage': following}


TOOLS = frozenset({'research_attachments', 'research_attachment_text_save', 'research_attachment_text'})


def tool(store, name, body, arguments):
    if name == 'research_attachments':
        return agent_listing(store, body)
    require_schema(store)
    if name == 'research_attachment_text':
        return read_text(store, body)
    # Only the id is kept for retries; an identical retry reports the attachment as it is now.
    result, _ = store.mutate(body.mutationId, 'tool:' + name, arguments, lambda: save_text(store, body),
                             reference=lambda result: {'id': result['id'], 'savedPages': result['savedPages']},
                             replay=lambda stored: text_state(owned(store, stored['id']), stored['savedPages']))
    return result


# Relation evidence -------------------------------------------------------------

def evidence_view(store, entries):
    """Stored evidence with the name, version and state its attachment has now."""
    rows = by_ids(store, [entry['attachment']['id'] for entry in entries if entry.get('attachment')]) \
        if any(entry.get('attachment') for entry in entries) else {}

    def point(entry):
        given = entry.get('attachment')
        row = rows.get(given['id']) if given else None
        return {'id': given['id'], 'page': given['page'], 'fileName': row.file_name, 'version': row.version,
                'deleted': row.deleted_at is not None} if row is not None else None
    return [{**entry, 'attachment': point(entry)} for entry in entries]


def check_evidence(store, entries, stored):
    require_schema(store)
    cited = [entry for entry in entries if entry.attachment]
    rows = by_ids(store, [entry.attachment.id for entry in cited])
    kept = {entry['attachment']['id'] for entry in stored if entry.get('attachment')}
    for entry in cited:
        row = rows.get(entry.attachment.id)
        if row is None or row.material_id != parse_id(entry.itemId):
            store.reject('evidence_attachment_mismatch', 'Evidence must cite an attachment of that material')
        if row.deleted_at is not None and entry.attachment.id not in kept:
            store.reject('evidence_attachment_deleted', 'Evidence cannot cite a deleted attachment')
