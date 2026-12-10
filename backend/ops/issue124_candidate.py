"""#124 B5 operator checks (REMOVE-CHATBOT.md). Module-level imports are the standard library only, so
`manifest` and `rowdiff` also run with a node's python3 -I -B; `check` and `verify-live` run in the API image.

check --database restore_124_X --marker M --inventory FILE --confirm-isolated-candidate
    (candidate Pod, hosting-ops Secret, POST_IMAGE_ROOT = the candidate copy) restore_candidate (reviewed grants),
    then as the API role: validate_research == M, check_ready, image inventory equal to the saved live one.
manifest ROOT
    one line per entry under ROOT (ROOT itself excluded): path, type, uid:gid, mode, size, sha256 (files) or link
    target (links); sorted; lstat only, never follows a link. Any unreadable entry fails (rc 1); no pipeline.
rowdiff BEFORE AFTER
    compares two issue124-row-keys.sql outputs: per table, rows added / removed / changed by primary key (a table
    without one is keyed by the whole row). Counts deletions and changes that carry no timestamp.
verify-live --marker M --inventory FILE --release SHA [--base URL]
    (the unrouted verify Pod made from the api Deployment's own template, before writes resume) as that Pod's API
    role: validate_research == M and check_ready; image inventory equal to the saved one; over HTTP to the local
    server: /readyz 200, /api/version names SHA, the removed chatbot routes answer 404.
Every command prints names, counts and hashes only and exits non-zero on any failure.
"""
import argparse
import hashlib
import json
import os
import re
import stat
import sys

API_ROLE = 'anxious_api'
# The routes #124 removed (their paths before #124, b326d38): anonymous GETs must be 404 on the new image.
REMOVED_ROUTES = ('/api/research/sessions', '/api/research/codex/status', '/api/research/post-proposals',
                  '/api/research/document-proposals',
                  '/api/research/documents/00000000-0000-4000-8000-000000000000/proposals',
                  '/api/internal/research/tools')


def candidate_urls(admin_url, password, database):
    from sqlalchemy.engine import make_url
    if not re.fullmatch(r'restore_[a-z0-9_]+', database):
        raise ValueError('An explicit restore_* candidate name is required')
    admin = make_url(admin_url)
    if not admin.database or admin.database == database or admin.database.startswith('restore_'):
        raise ValueError('The admin URL must name the live database, and the candidate must differ from it')
    if len(password) < 16:
        raise ValueError('The API role password is required')
    restore = admin.set(database=database)
    return restore, restore.set(username=API_ROLE, password=password)


def compare_images(expected, result):
    if expected.get('images') != result.get('images'):
        raise RuntimeError('Image inventory mismatch')
    return len(result['images'])


def api_checks(engine, marker, expected):
    """As the given engine's role: schema marker, readiness and the image inventory."""
    from sqlalchemy.orm import Session
    from app.database import check_ready
    from app.research_schema_contract import validate_research
    from ops.post_image_inventory import inventory
    with engine.connect() as connection:
        if validate_research(connection) != marker:
            raise RuntimeError('Schema check failed')
    check_ready(engine)
    with Session(engine) as db:
        return compare_images(expected, inventory(db))


def check(database, marker, inventory_path):
    from sqlalchemy import create_engine
    from sqlalchemy.pool import NullPool
    from app.research_schema_contract import SERVED
    from app.restore_research import restore_candidate
    from app.settings import secret
    if marker not in SERVED:
        raise ValueError('The marker must be a revision this image serves')
    password = secret('API_DATABASE_PASSWORD')
    restore, api_url = candidate_urls(secret('ADMIN_DATABASE_URL'), password, database)
    with open(inventory_path) as source:
        expected = json.load(source)
    if restore_candidate(restore.render_as_string(hide_password=False), password, database) != marker:
        raise RuntimeError('Candidate marker differs from the backup marker')
    api = create_engine(api_url, poolclass=NullPool, hide_parameters=True, connect_args={'connect_timeout': 3})
    try:
        with api.connect() as connection:
            if connection.exec_driver_sql('SELECT current_database(), current_user').one() != (database, API_ROLE):
                raise RuntimeError('Not connected to the candidate as the API role')
        images = api_checks(api, marker, expected)
    finally:
        api.dispose()
    return {'pass': True, 'database': database, 'marker': marker, 'images': images}


def manifest(root):
    """Sorted lines for every entry under root; lstat only, links are recorded, never followed."""
    lines = []
    root_info = os.lstat(root)
    if not stat.S_ISDIR(root_info.st_mode):
        raise RuntimeError('The manifest root is not a directory')

    def fail(error):
        raise error
    for directory, names, files in os.walk(root, onerror=fail, followlinks=False):
        for name in sorted(names + files):
            path = os.path.join(directory, name)
            relative = os.path.relpath(path, root)
            info = os.lstat(path)
            mode, owner = stat.S_IMODE(info.st_mode), f'{info.st_uid}:{info.st_gid}'
            if stat.S_ISDIR(info.st_mode):
                lines.append(f'{relative}\td\t{owner}\t{mode:04o}\t-\t-')
            elif stat.S_ISREG(info.st_mode):
                digest = hashlib.sha256()
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
                with os.fdopen(fd, 'rb') as source:
                    if (os.fstat(source.fileno()).st_ino, os.fstat(source.fileno()).st_dev) != (info.st_ino, info.st_dev):
                        raise RuntimeError('Entry changed while reading: ' + relative)
                    for block in iter(lambda: source.read(1 << 20), b''):
                        digest.update(block)
                lines.append(f'{relative}\tf\t{owner}\t{mode:04o}\t{info.st_size}\t{digest.hexdigest()}')
            elif stat.S_ISLNK(info.st_mode):
                lines.append(f'{relative}\tl\t{owner}\t{mode:04o}\t-\t{os.readlink(path)}')
            else:
                lines.append(f'{relative}\to\t{owner}\t{mode:04o}\t-\t-')
    return sorted(lines)


def read_rows(path):
    rows = {}
    with open(path) as source:
        for number, line in enumerate(source, 1):
            parts = line.rstrip('\n').split('|')
            if len(parts) != 3 or not all(parts):
                raise RuntimeError(f'Malformed row-key line {number}')
            table, key, value = parts
            if key in rows.setdefault(table, {}):
                raise RuntimeError(f'Duplicate key in {table}')
            rows[table][key] = value
    return rows


def rowdiff(before_path, after_path):
    before, after = read_rows(before_path), read_rows(after_path)
    result = {}
    for table in sorted(set(before) | set(after)):
        old, new = before.get(table, {}), after.get(table, {})
        added = len(set(new) - set(old))
        removed = len(set(old) - set(new))
        changed = sum(1 for key in set(old) & set(new) if old[key] != new[key])
        if added or removed or changed:
            result[table] = {'added': added, 'removed': removed, 'changed': changed}
    return result


def verify_live(marker, inventory_path, release, base):
    import urllib.error
    import urllib.request
    from sqlalchemy import create_engine
    from sqlalchemy.pool import NullPool
    from app.settings import secret
    with open(inventory_path) as source:
        expected = json.load(source)
    engine = create_engine(secret('DATABASE_URL'), poolclass=NullPool, hide_parameters=True,
                           connect_args={'connect_timeout': 3})
    try:
        images = api_checks(engine, marker, expected)
    finally:
        engine.dispose()

    # Like app.probe: no proxy from the environment. /readyz is at the root; the API routes follow APP_BASE_PATH.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    prefix = os.environ.get('APP_BASE_PATH', '')

    def status(path):
        try:
            with opener.open(base + path, timeout=10) as response:
                return response.status, response.read(65536)
        except urllib.error.HTTPError as error:
            return error.code, b''
    code, _ = status('/readyz')
    if code != 200:
        raise RuntimeError(f'/readyz {code}')
    code, body = status(prefix + '/api/version')
    if code != 200 or json.loads(body).get('sha') != release:
        raise RuntimeError('/api/version does not name the release')
    wrong = [path for path in REMOVED_ROUTES if status(prefix + path)[0] != 404]
    if wrong:
        raise RuntimeError('Removed routes answer: ' + ','.join(wrong))
    return {'pass': True, 'marker': marker, 'images': images, 'release': release, 'removed_routes_404': len(REMOVED_ROUTES)}


def main(argv=None):
    parser = argparse.ArgumentParser(description='#124 operator checks')
    commands = parser.add_subparsers(dest='command', required=True)
    one = commands.add_parser('check')
    one.add_argument('--database', required=True)
    one.add_argument('--marker', required=True)
    one.add_argument('--inventory', required=True)
    one.add_argument('--confirm-isolated-candidate', action='store_true', required=True)
    two = commands.add_parser('manifest')
    two.add_argument('root')
    three = commands.add_parser('rowdiff')
    three.add_argument('before')
    three.add_argument('after')
    four = commands.add_parser('verify-live')
    four.add_argument('--marker', required=True)
    four.add_argument('--inventory', required=True)
    four.add_argument('--release', required=True)
    four.add_argument('--base', default='http://127.0.0.1:8080')
    args = parser.parse_args(argv)
    if args.command == 'check':
        print(json.dumps(check(args.database, args.marker, args.inventory), sort_keys=True))
    elif args.command == 'manifest':
        for line in manifest(args.root):
            print(line)
    elif args.command == 'rowdiff':
        print(json.dumps(rowdiff(args.before, args.after), sort_keys=True))
    else:
        if not re.fullmatch(r'[0-9a-f]{40}', args.release):
            raise ValueError('--release is the full release SHA')
        print(json.dumps(verify_live(args.marker, args.inventory, args.release, args.base), sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
