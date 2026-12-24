"""Check the configured attachment store before it is used (#106): put, size, get, list and delete one small object.

Uses no database. The object has a new random name and is deleted at the end; when a step fails, its name is printed
so the operator can delete it. Prints step names and HTTP status codes only.
"""
import asyncio
import hashlib
import io
import sys
import uuid

from app.attachment_store import StoreUnavailable, configured_store

CONTENT = b'%PDF-1.4\n% attachment store check\nstartxref\n9\n%%EOF\n'


async def check(store, say=print):
    identity, step = uuid.uuid4(), 'put'
    try:
        await store.put(identity, io.BytesIO(CONTENT), len(CONTENT), hashlib.sha256(CONTENT).hexdigest())
        say('put: ok')
        step = 'size'
        if await store.size(identity) != len(CONTENT):
            raise StoreUnavailable('unexpected length')
        say('size: ok')
        step = 'get'
        async with store.open(identity) as (_, chunks):
            if b''.join([chunk async for chunk in chunks]) != CONTENT:
                raise StoreUnavailable('unexpected content')
        say('get: ok')
        step = 'list'
        if (await store.listing()).get(str(identity)) != len(CONTENT):
            raise StoreUnavailable('object is not listed')
        say('list: ok')
        step = 'delete'
        await store.delete(identity)
        if await store.size(identity) is not None:
            raise StoreUnavailable('object is still there')
        say('delete: ok')
        return True
    except StoreUnavailable as error:
        say(step + ': FAILED (' + str(error) + '); object ' + str(identity) + ' may remain')
        return False


def main():
    store = configured_store()
    if store is None:
        print('Attachment store is not configured', file=sys.stderr)
        return 1
    return 0 if asyncio.run(check(store)) else 1


if __name__ == '__main__':
    sys.exit(main())
