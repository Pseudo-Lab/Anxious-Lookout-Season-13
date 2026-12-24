"""Compare the attachment ledger with the object store (#106). Read-only unless an option says otherwise.

  python -m ops.attachment_inventory                      counts and ids of every difference
  python -m ops.attachment_inventory --manifest           "sha256  id" of every live attachment, for a copied bucket
  python -m ops.attachment_inventory --clean              delete objects of ended uploads and deleted attachments
  python -m ops.attachment_inventory --delete-unknown ID  delete one object that the ledger does not know

Unknown objects are never deleted by themselves: after a database restore they may be the only copy of an upload
made since that backup. Ids and sizes only; no file name, owner or credential is printed.
"""
import argparse
import asyncio
import json
import sys
from uuid import UUID

from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from app.attachment_models import Attachment, AttachmentObject
from app.attachment_store import StoreUnavailable, configured_store
from app.attachments import RESERVED, Attachments, now, sweep
from app.database import database
from app.settings import secret


def ledger(sessions):
    """({object id: (state, size, due)}, {live attachment id: sha256})."""
    with sessions() as db:
        objects = {str(row.id): (row.state, row.size, row.state == 'deleting' or (row.state == 'reserved' and row.attempted_at < now() - RESERVED))
                   for row in db.scalars(select(AttachmentObject))}
        live = {str(identity): sha256 for identity, sha256 in db.execute(
            select(Attachment.id, Attachment.sha256).where(Attachment.deleted_at.is_(None)))}
    return objects, live


def compare(before, found, after, live):
    """`found` was listed between the two ledger reads, so an upload or deletion running meanwhile is no difference."""
    stored = {identity: size for identity, (state, size, _) in after.items()
              if state == 'stored' and before.get(identity, ('',))[0] == 'stored'}
    return {
        'missing': sorted(set(stored) - set(found)),
        'sizeMismatch': sorted(identity for identity, size in stored.items() if identity in found and found[identity] != size),
        'unknown': {identity: found[identity] for identity in sorted(set(found) - set(before) - set(after))},
        'withoutLedger': sorted(identity for identity in live if after.get(identity, ('',))[0] != 'stored'),
        'cleanupDue': sorted(identity for identity, (_, _, due) in after.items() if due),
        'counts': {'objects': len(found), 'ledger': len(after), 'live': len(live),
                   'uploading': sum(1 for state, _, due in after.values() if state == 'reserved' and not due)},
        'bytes': {'ledger': sum(size for _, size, _ in after.values()), 'objects': sum(found.values())}}


async def inspect(store, sessions):
    before, _ = ledger(sessions)
    found = await store.listing()
    return compare(before, found, *ledger(sessions))


async def clean(store, sessions):
    removed = 0
    # A failed object is not due again for two minutes, so this ends.
    while done := await sweep(Attachments(store), sessions, run_in_threadpool, limit=50):
        removed += done
    return {'removed': removed, **await inspect(store, sessions)}


async def delete_unknown(store, sessions, identity):
    if identity not in (await inspect(store, sessions))['unknown']:
        raise RuntimeError('Not an unknown object')
    await store.delete(identity)
    return {'deleted': identity}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    action = parser.add_mutually_exclusive_group()
    action.add_argument('--manifest', action='store_true')
    action.add_argument('--clean', action='store_true')
    action.add_argument('--delete-unknown', metavar='ID', type=lambda value: str(UUID(value)))
    args = parser.parse_args(argv)
    engine, sessions = database(secret('DATABASE_URL'))
    try:
        if args.manifest:
            for identity, sha256 in sorted(ledger(sessions)[1].items()):
                print(sha256 + '  ' + identity)
            return 0
        store = configured_store()
        if store is None:
            print('Attachment store is not configured', file=sys.stderr)
            return 1
        result = asyncio.run(clean(store, sessions) if args.clean else delete_unknown(store, sessions, args.delete_unknown)
                             if args.delete_unknown else inspect(store, sessions))
    except (StoreUnavailable, RuntimeError) as error:
        print('Attachment inventory failed: ' + str(error), file=sys.stderr)
        return 1
    finally:
        engine.dispose()
    print(json.dumps(result, indent=2, sort_keys=True))
    return 2 if any(result.get(key) for key in ('missing', 'sizeMismatch', 'withoutLedger')) else 0


if __name__ == '__main__':
    sys.exit(main())
