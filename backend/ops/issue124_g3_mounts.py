"""#124 step 4.7, production decision G3 as revised by G5 (#130): the mounts under
/var/lib/anxious-lookout/user-runners, read from mountinfo, and the next single step that removes them.
Run as root on the node, standard library only:

    python3 -I -B backend/ops/issue124_g3_mounts.py table COUNT OUTDIR     # the table, for the user's approval
    python3 -I -B backend/ops/issue124_g3_mounts.py check TABLE OUTDIR     # right before every step

Both read the live state themselves (/proc/self/mountinfo; `losetup -l -n -r -O NAME,MAJ:MIN,BACK-MAJ:MIN,
BACK-INO,AUTOCLEAR`; the mountinfo of every other mount namespace under /proc) and keep each raw read in OUTDIR, a
new directory. They change nothing.

The shape production showed (#124 comment 7644883209): the path is bound onto itself (`shared:1`), and under it
each loop device is mounted twice. One entry hangs under the self-bind; the other is its propagated copy under the
self-bind's parent, hidden by the bind, in the same peer group. `losetup` prints BACK-FILE relative to the container
that attached the device, so a backing file is matched by BACK-MAJ:MIN and BACK-INO against
<path>/<id>/{control,native}.ext4 on the host, never by name.

table: refuses (rc 1) unless the tree is exactly that shape:
  - one mount at the path itself: a bind of the parent mount's own filesystem at the same place (same MAJ:MIN,
    root = the parent's root joined with the path);
  - every other mount at or under the path is a loop device, ext4, root /, either under the self-bind ("upper") or
    under the self-bind's parent ("lower"); each device has exactly one upper and one lower at the same target, both
    in one peer group (shared:N); no mount under a loop mount;
  - each of those devices is in the loop list with its MAJ:MIN, and its backing (BACK-MAJ:MIN, BACK-INO) is exactly
    one regular file <path>/<id>/{control,native}.ext4; no other loop device has one of those backings;
  - no mount of those devices outside the path, and none in any other mount namespace;
  - COUNT devices.
  It writes OUTDIR/table.json and prints the table.
check: compares the live state with table.json and prints one NEXT line, or refuses (rc 1):
  - every mount at or under the path is a table row with the same fields (mount IDs are never reused silently);
  - a lower entry is gone only after its upper; the self-bind is gone only after every upper;
  - a table device is attached with the same fields while any of its rows is present;
  - the same outside-the-path and other-namespace rules as table.
  NEXT, in this order: a device whose rows are all gone but which is still attached (AUTOCLEAR 0: `losetup -d`;
  AUTOCLEAR 1: wait, the kernel detaches it), an upper entry (deepest first), the self-bind, a lower entry (only
  reachable once the bind is gone), else DONE: nothing is mounted at or under the path and no table device is
  attached. Whether the kernel's umount propagation takes a lower entry with its upper is seen here, not assumed.
rc: 0 table made / state as allowed; 1 refused (the reason is printed); 2 usage or a failed read.
"""
import json
import os
import posixpath
import re
import shlex
import subprocess
import sys

PATH = '/var/lib/anxious-lookout/user-runners'
PROC = '/proc'
BACKING_NAMES = ('control.ext4', 'native.ext4')
LOSETUP = ['losetup', '-l', '-n', '-r', '-O', 'NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-INO,AUTOCLEAR']
LOOP_NAME = re.compile(r'/dev/loop[0-9]+')
DEV = re.compile(r'[0-9]+:[0-9]+')
ESCAPE = re.compile(r'\\([0-7]{3})')


class Refused(Exception):
    pass


class ReadFailed(Exception):
    pass


def unescape(field):
    return ESCAPE.sub(lambda m: chr(int(m.group(1), 8)), field)


def mountinfo(text):
    """Rows of a mountinfo text: id, parent, dev, root, target, peer, fstype, source."""
    rows = []
    for line in text.splitlines():
        fields = line.split(' ')
        if '-' not in fields[6:]:
            raise ReadFailed('a mountinfo line has no separator')
        cut = fields.index('-', 6)
        if len(fields) < cut + 3 or not fields[0].isdigit() or not fields[1].isdigit() or not DEV.fullmatch(fields[2]):
            raise ReadFailed('a mountinfo line is malformed')
        shared = [tag for tag in fields[6:cut] if tag.startswith('shared:')]
        rows.append({'id': int(fields[0]), 'parent': int(fields[1]), 'dev': fields[2], 'root': unescape(fields[3]),
                     'target': unescape(fields[4]), 'peer': shared[0] if len(shared) == 1 else None,
                     'fstype': fields[cut + 1], 'source': unescape(fields[cut + 2])})
    if len({row['id'] for row in rows}) != len(rows):
        raise ReadFailed('mountinfo repeats a mount ID')
    return rows


def loops(text):
    """name -> {name, dev, back_dev, back_ino, autoclear} from the raw loop list."""
    found = {}
    for line in text.splitlines():
        fields = line.split()
        if len(fields) != 5 or not LOOP_NAME.fullmatch(fields[0]) or not DEV.fullmatch(fields[1]) \
                or not DEV.fullmatch(fields[2]) or not fields[3].isdigit() or fields[4] not in ('0', '1') \
                or fields[0] in found:
            raise ReadFailed('a loop list line is malformed')
        found[fields[0]] = {'name': fields[0], 'dev': fields[1], 'back_dev': fields[2], 'back_ino': int(fields[3]),
                            'autoclear': int(fields[4])}
    return found


def under(target, path, strict=False):
    return (not strict and target == path) or target.startswith(path + '/')


def backings(path):
    """(dev, ino) -> host path of every <path>/<id>/{control,native}.ext4; lstat only, nothing is opened."""
    found = {}
    try:
        entries = sorted(os.scandir(path), key=lambda entry: entry.name)
    except OSError:
        raise ReadFailed('the path cannot be listed') from None
    for entry in entries:
        if not entry.is_dir(follow_symlinks=False):
            continue
        for name in BACKING_NAMES:
            file = posixpath.join(path, entry.name, name)
            try:
                st = os.lstat(file)
            except FileNotFoundError:
                continue
            except OSError:
                raise ReadFailed('a backing file cannot be read') from None
            if (st.st_mode & 0o170000) != 0o100000:
                raise Refused('%s is not a regular file' % file)
            found[('%d:%d' % (os.major(st.st_dev), os.minor(st.st_dev)), st.st_ino)] = file
    return found


def other_namespaces(devs):
    """[(namespace, target, dev)] of mounts of these devices in any mount namespace other than this one."""
    try:
        own = os.readlink(posixpath.join(PROC, 'self', 'ns', 'mnt'))
    except OSError:
        raise ReadFailed('the own mount namespace cannot be read') from None
    seen, hits = {own}, []
    for pid in sorted((name for name in os.listdir(PROC) if name.isdigit()), key=int):
        try:
            ns = os.readlink(posixpath.join(PROC, pid, 'ns', 'mnt'))
            if ns in seen:
                continue
            with open(posixpath.join(PROC, pid, 'mountinfo'), encoding='utf-8', errors='surrogateescape') as stream:
                text = stream.read()
        except (FileNotFoundError, ProcessLookupError):
            continue  # the process ended between the listing and the read
        except OSError:
            raise ReadFailed('a mount namespace cannot be read') from None
        seen.add(ns)
        hits += [(ns, row['target'], row['dev']) for row in mountinfo(text) if row['dev'] in devs]
    return hits


def common(rows, loop_list, devs, names, backs):
    """The rules table and check share: no mount of a table device outside the path, none in another namespace,
    and no other loop device on one of the table's backing files."""
    outside = [row['target'] for row in rows if (row['dev'] in devs or row['source'] in names)
               and not under(row['target'], PATH)]
    if outside:
        raise Refused('a table device is also mounted outside the path: %s' % ', '.join(sorted(outside)))
    elsewhere = other_namespaces(devs)
    if elsewhere:
        raise Refused('a table device is mounted in another mount namespace: %d mounts in %d namespaces'
                      % (len(elsewhere), len({hit[0] for hit in elsewhere})))
    again = [loop['name'] for loop in loop_list.values()
             if loop['name'] not in names and (loop['back_dev'], loop['back_ino']) in backs]
    if again:
        raise Refused('another loop device is attached to a table backing file: %s' % ', '.join(sorted(again)))


def depth(row):
    return row['target'].count('/')


def build_table(count, mountinfo_text, losetup_text):
    rows, loop_list = mountinfo(mountinfo_text), loops(losetup_text)
    by_id = {row['id']: row for row in rows}
    tree = [row for row in rows if under(row['target'], PATH)]
    binds = [row for row in tree if row['target'] == PATH]
    if len(binds) != 1:
        raise Refused('%d mounts at the path itself, not one self-bind' % len(binds))
    bind = binds[0]
    parent = by_id.get(bind['parent'])
    if parent is None or parent['dev'] != bind['dev'] \
            or not (parent['target'] == '/' or under(PATH, parent['target'], strict=True)):
        raise Refused('the mount at the path is not a bind of its parent filesystem')
    rel = posixpath.relpath(PATH, parent['target'])
    if posixpath.normpath(posixpath.join(parent['root'], rel)) != bind['root']:
        raise Refused('the mount at the path is not bound onto itself (root %s)' % bind['root'])
    pairs = {}
    for row in tree:
        if row is bind:
            continue
        side = 'upper' if row['parent'] == bind['id'] else 'lower' if row['parent'] == bind['parent'] else None
        if side is None:
            raise Refused('mount %d at %s hangs under neither the self-bind nor its parent'
                          % (row['id'], row['target']))
        if not LOOP_NAME.fullmatch(row['source']) or row['fstype'] != 'ext4' or row['root'] != '/':
            raise Refused('mount %d at %s is not a whole ext4 loop mount' % (row['id'], row['target']))
        pair = pairs.setdefault(row['source'], {})
        if side in pair:
            raise Refused('%s has more than one %s mount' % (row['source'], side))
        pair[side] = row
    backs = backings(PATH)
    devices = []
    for name in sorted(pairs, key=lambda n: int(n[len('/dev/loop'):])):
        pair, loop = pairs[name], loop_list.get(name)
        if set(pair) != {'upper', 'lower'}:
            raise Refused('%s does not have exactly one upper and one lower mount' % name)
        upper, lower = pair['upper'], pair['lower']
        if upper['target'] != lower['target'] or upper['dev'] != lower['dev'] or upper['peer'] is None \
                or upper['peer'] != lower['peer']:
            raise Refused('the two mounts of %s differ in target, device or peer group' % name)
        if loop is None or loop['dev'] != upper['dev']:
            raise Refused('%s is not in the loop list with the mounted MAJ:MIN' % name)
        backing = backs.get((loop['back_dev'], loop['back_ino']))
        if backing is None:
            raise Refused('the backing of %s is not one of <path>/<id>/{control,native}.ext4' % name)
        devices.append(dict(loop, backing=backing, upper=upper, lower=lower))
    children = {row['parent'] for row in tree}
    if any(device[side]['id'] in children for device in devices for side in ('upper', 'lower')):
        raise Refused('something is mounted under a loop mount')
    used = [(device['back_dev'], device['back_ino']) for device in devices]
    if len(set(used)) != len(used):
        raise Refused('two table devices share a backing file')
    if len(devices) != count:
        raise Refused('%d loop devices, not the %d approved' % (len(devices), count))
    common(rows, loop_list, {d['dev'] for d in devices}, {d['name'] for d in devices}, set(used))
    return {'path': PATH, 'bind': bind, 'bind_parent': parent['id'], 'devices': devices}


def table_lines(table):
    bind = table['bind']
    yield 'self-bind: id %d parent %d dev %s root %s %s %s' % (bind['id'], bind['parent'], bind['dev'], bind['root'],
                                                                 bind['fstype'], bind['peer'] or 'private')
    for d in table['devices']:
        yield ('%s %s autoclear %d backing %s (%s ino %d) target %s %s: upper id %d parent %d, lower id %d parent %d'
               % (d['name'], d['dev'], d['autoclear'], posixpath.relpath(d['backing'], table['path']), d['back_dev'],
                  d['back_ino'], posixpath.relpath(d['upper']['target'], table['path']), d['upper']['peer'],
                  d['upper']['id'], d['upper']['parent'], d['lower']['id'], d['lower']['parent']))
    yield '%d devices, %d mount entries under the path plus the self-bind' % (len(table['devices']),
                                                                             2 * len(table['devices']))


def next_step(table, mountinfo_text, losetup_text):
    """(NEXT line, state lines) for the live state against the table, or Refused."""
    rows, loop_list = mountinfo(mountinfo_text), loops(losetup_text)
    bind, devices = table['bind'], table['devices']
    known = {bind['id']: bind}
    for d in devices:
        known[d['upper']['id']], known[d['lower']['id']] = d['upper'], d['lower']
    present = set()
    for row in rows:
        if under(row['target'], PATH):
            if known.get(row['id']) != row:
                raise Refused('mount %d at %s is not the table row of that ID' % (row['id'], row['target']))
            present.add(row['id'])
    common(rows, loop_list, {d['dev'] for d in devices}, {d['name'] for d in devices},
           {(d['back_dev'], d['back_ino']) for d in devices})
    expected = ('name', 'dev', 'back_dev', 'back_ino', 'autoclear')
    states, release = [], None
    for d in devices:
        up, low = d['upper']['id'] in present, d['lower']['id'] in present
        attached = loop_list.get(d['name'])
        if attached is not None and any(attached[key] != d[key] for key in expected):
            raise Refused('%s is attached with other fields than the table' % d['name'])
        if low and not up:
            pass  # the upper went first and umount did not propagate to the lower
        elif up and not low:
            raise Refused('the lower mount of %s is gone while its upper is still there' % d['name'])
        if (up or low) and attached is None:
            raise Refused('%s is detached while still mounted' % d['name'])
        if up and bind['id'] not in present:
            raise Refused('the self-bind is gone while an upper mount of %s is there' % d['name'])
        states.append('%s upper %s lower %s %s' % (d['name'], 'mounted' if up else 'gone', 'mounted' if low else 'gone',
                                                  'attached' if attached else 'detached'))
        if not up and not low and attached is not None and release is None:
            release = ('NEXT: losetup -d %s' % d['name'] if d['autoclear'] == 0 else
                       'NEXT: wait for %s (AUTOCLEAR 1, every mount gone, the kernel detaches it)' % d['name'])
    states.append('self-bind %s' % ('mounted' if bind['id'] in present else 'gone'))
    if release:
        return release, states
    for side in ('upper', 'lower'):
        if side == 'lower' and bind['id'] in present:
            return 'NEXT: umount -- %s   (self-bind, mount %d)' % (shlex.quote(PATH), bind['id']), states
        left = sorted((d[side] for d in devices if d[side]['id'] in present), key=lambda r: (-depth(r), r['target']))
        if left:
            return 'NEXT: umount -- %s   (%s mount %d)' % (shlex.quote(left[0]['target']), side, left[0]['id']), states
    return 'DONE: nothing mounted at or under %s, no table device attached' % PATH, states


def read_live(outdir):
    """Read mountinfo and the loop list, keep both in a new OUTDIR, and return their texts."""
    try:
        with open('/proc/self/mountinfo', encoding='utf-8', errors='surrogateescape') as stream:
            mount_text = stream.read()
        done = subprocess.run(LOSETUP, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ReadFailed('mountinfo or the loop list could not be read') from None
    if done.returncode != 0:
        raise ReadFailed('losetup rc %d' % done.returncode)
    loop_text = done.stdout.decode('utf-8', 'surrogateescape')
    try:
        os.mkdir(outdir, 0o700)
    except OSError:
        raise ReadFailed('OUTDIR must be a new directory') from None
    for name, text in (('mountinfo.txt', mount_text), ('losetup.txt', loop_text)):
        with open(os.path.join(outdir, name), 'x', encoding='utf-8', errors='surrogateescape') as stream:
            stream.write(text)
    return mount_text, loop_text


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        if len(argv) == 3 and argv[0] == 'table' and argv[1].isdigit() and int(argv[1]) > 0:
            mount_text, loop_text = read_live(argv[2])
            table = build_table(int(argv[1]), mount_text, loop_text)
            with open(os.path.join(argv[2], 'table.json'), 'x', encoding='utf-8') as stream:
                json.dump(table, stream, indent=1, sort_keys=True)
                stream.write('\n')
            for line in table_lines(table):
                print(line)
            return 0
        if len(argv) == 3 and argv[0] == 'check':
            with open(argv[1], encoding='utf-8') as stream:
                table = json.load(stream)
            if table.get('path') != PATH:
                raise Refused('the table is for another path')
            mount_text, loop_text = read_live(argv[2])
            step, states = next_step(table, mount_text, loop_text)
            for line in states:
                print(line)
            print(step)
            return 0
    except Refused as refused:
        print('REFUSED: %s' % refused)
        return 1
    except (ReadFailed, OSError, ValueError, KeyError, TypeError) as failed:
        print('FAILED: %s' % (failed if isinstance(failed, ReadFailed) else 'a read failed or the table is malformed'))
        return 2
    print('usage: table COUNT OUTDIR | check TABLE OUTDIR')
    return 2


if __name__ == '__main__':
    sys.exit(main())
