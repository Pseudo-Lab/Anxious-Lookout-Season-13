"""#124 step 4.7, production decision G3 as revised by G5 (#130): the mounts under
/var/lib/anxious-lookout/user-runners, read from mountinfo, and the next single step that removes them.
Run as root on the node, standard library only:

    python3 -I -B backend/ops/issue124_g3_mounts.py table COUNT OUTDIR             # the table, for the user
    python3 -I -B backend/ops/issue124_g3_mounts.py check TABLE SHA256 OUTDIR      # right before every step

Both read the live state themselves (/proc/self/mountinfo; `losetup -l -n -r -O NAME,MAJ:MIN,BACK-MAJ:MIN,
BACK-INO,AUTOCLEAR`; the mountinfo of every other mount namespace, from that namespace's own root) and keep each
raw read in OUTDIR, a new directory. They change nothing outside a forked child that only reads.

The shape production showed (#124 comment 7644883209): the path is bound onto itself (`shared:1`), and under it
each loop device is mounted twice. One entry hangs under the self-bind; the other is its propagated copy under the
self-bind's parent, hidden by the bind, in the same peer group. `losetup` prints BACK-FILE relative to the container
that attached the device, so a backing file is matched by BACK-MAJ:MIN and BACK-INO against
<path>/<id>/{control,native}.ext4 on the host, never by name.

A mount "of the tree" is a mount of a table loop device, or a mount of the self-bind's filesystem (same MAJ:MIN)
whose root is the self-bind's root or lies under it: another view of the same files (#130 review).

table: refuses (rc 1) unless the tree is exactly that shape:
  - one mount at the path itself: a bind of the parent mount's own filesystem at the same place (same MAJ:MIN,
    root = the parent's root joined with the path);
  - every other mount at or under the path is a loop device, ext4, root /, either under the self-bind ("upper") or
    under the self-bind's parent ("lower"); each device has exactly one upper and one lower at the same target, both
    in one peer group (shared:N); no mount under a loop mount;
  - each of those devices is in the loop list with its MAJ:MIN, and its backing (BACK-MAJ:MIN, BACK-INO) is exactly
    one regular file <path>/<id>/{control,native}.ext4, and no two candidate files share a device and inode (a hard
    link would make the backing ambiguous);
  - every loop device attached to any regular file in the path's own filesystem (attached or mounted or not) is a
    table device (#130 review r2);
  - outside the path, no mount of the tree in this namespace;
  - propagation, as the kernel does it (Documentation/filesystems/sharedsubtree.rst, fs/pnode.c): an umount of a
    mount whose parent is in peer group N reaches, in every mount that receives from N (its peers, its slaves, and
    on through a slave's own peer group, in any namespace), the mount at the same place, whatever its device. For
    every table row, each mount at such a place must be a copy of the row (same MAJ:MIN and root); anything else
    there, or a receiving mount of another filesystem (undecidable), refuses;
  - in another mount namespace, a mount of the tree only where an umount of a table row reaches it, so the host's
    umounts take it along (a slave copy, such as a systemd service's private namespace). Each such copy is recorded
    in the table (namespace, mount ID, parent, target, device, root, tags) and so covered by the approved hash;
  - every namespace is judged on its view from its own root: /proc/<pid>/mountinfo shows only what that process's
    root reaches (fs/proc_namespace.c), and a chroot to a mount's root looks whole. So a forked child enters each
    other namespace with setns(CLONE_NEWNS), which sets its root to the namespace's root, and reads its own
    mountinfo (#130 review r4). A namespace that cannot be entered or read refuses. Everything (this namespace, the
    loop list, every other namespace) is read twice, and the two reads must be identical;
  - COUNT devices.
  It writes OUTDIR/table.json, prints the table, and last its sha256: the value the user approves.
check: refuses (rc 1) unless TABLE's sha256 is SHA256, the approved one. It then compares the live state with the
  table, and prints each device's state, one STEP line (what the step is) and one line to act on, or refuses:
  - every mount at or under the path is a table row with the same fields (mount IDs are never reused silently);
  - a lower entry is gone only after its upper; the self-bind is gone only after every upper;
  - a table device is attached with the same fields while any of its rows is present;
  - the loop, outside-the-path, propagation and other-namespace rules of table, for the rows still present: a copy in
    another namespace that no present row's umount reaches refuses, and so does one the table did not record or
    one whose fields changed; a recorded copy that is gone is fine.
  The line to act on, in this order:
  - a device whose rows are all gone but which is still attached: `NEXT: losetup -d <device>` for AUTOCLEAR 0, or
    `WAIT: <device> …` for AUTOCLEAR 1 (the kernel detaches it; read again);
  - `NEXT: umount -- <target>` for an upper entry (deepest first), the self-bind, then a lower entry (only reachable
    once the bind is gone);
  - else `DONE: …`: nothing of the tree is mounted anywhere and no table device is attached.
  Everything after `NEXT: ` is one shell command, run as printed. Whether the kernel's umount propagation takes a
  lower entry with its upper is seen here, not assumed.
rc: 0 table made / state as allowed; 1 refused (the reason is printed); 2 usage or a failed read.
"""
import hashlib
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
SHA256 = re.compile(r'[0-9a-f]{64}')
CLONE_NEWNS = 0x00020000


class Refused(Exception):
    pass


class ReadFailed(Exception):
    pass


def unescape(field):
    return ESCAPE.sub(lambda m: chr(int(m.group(1), 8)), field)


def mountinfo(text):
    """Rows of a mountinfo text: id, parent, dev, root, target, peer, master, fstype, source."""
    rows = []
    for line in text.splitlines():
        fields = line.split(' ')
        if '-' not in fields[6:]:
            raise ReadFailed('a mountinfo line has no separator')
        cut = fields.index('-', 6)
        if len(fields) < cut + 3 or not fields[0].isdigit() or not fields[1].isdigit() or not DEV.fullmatch(fields[2]):
            raise ReadFailed('a mountinfo line is malformed')
        tags = fields[6:cut]
        shared = [tag for tag in tags if tag.startswith('shared:')]
        master = [tag for tag in tags if tag.startswith('master:')]
        rows.append({'id': int(fields[0]), 'parent': int(fields[1]), 'dev': fields[2], 'root': unescape(fields[3]),
                     'target': unescape(fields[4]), 'peer': shared[0] if len(shared) == 1 else None,
                     'master': master[0] if len(master) == 1 else None,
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
    return (not strict and target == path) or target.startswith(path.rstrip('/') + '/')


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
            key = ('%d:%d' % (os.major(st.st_dev), os.minor(st.st_dev)), st.st_ino)
            if key in found:  # #130 review: a hard link would make the backing path ambiguous
                raise Refused('%s and %s are the same file (device and inode)' % (found[key], file))
            found[key] = file
    return found


def full_view(rows):
    """A view of a whole namespace: exactly one row whose parent is not in the view, mounted at '/'. A sanity check
    only: a process chrooted to a mount's root passes it too (#130 review r4), so views are never taken from other
    processes, only from a namespace's own root (namespace_text)."""
    ids = {row['id'] for row in rows}
    tops = [row for row in rows if row['parent'] not in ids]
    return len(tops) == 1 and tops[0]['target'] == '/'


def namespace_text(pid):
    """The mountinfo of the mount namespace of `pid`, seen from that namespace's own root (#130 review r4).

    A forked child enters the namespace with setns(CLONE_NEWNS). That sets its root and cwd to the namespace's root
    (man 2 setns), whatever root `pid` has, and the child reads its own mountinfo through the /proc it had before.
    Nothing outside the child changes. None if `pid` has ended; Refused if the namespace cannot be entered or read."""
    import ctypes  # only here: table and check need it, the tests replace this function
    try:
        ns_fd = os.open(posixpath.join(PROC, pid, 'ns', 'mnt'), os.O_RDONLY | os.O_CLOEXEC)
    except (FileNotFoundError, ProcessLookupError):
        return None
    proc_fd = os.open(PROC, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    read_end, write_end = os.pipe()
    child = os.fork()
    if child == 0:  # pragma: no cover - runs only as root on the node
        code = 4
        try:
            os.close(read_end)
            libc = ctypes.CDLL(None, use_errno=True)
            if libc.setns(ns_fd, CLONE_NEWNS) != 0:
                code = 3
                raise OSError(ctypes.get_errno(), 'setns')
            fd = os.open('self/mountinfo', os.O_RDONLY, dir_fd=proc_fd)
            while True:
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                while chunk:
                    chunk = chunk[os.write(write_end, chunk):]
            code = 0
        finally:
            os._exit(code)
    os.close(write_end)
    data = b''
    while True:
        chunk = os.read(read_end, 65536)
        if not chunk:
            break
        data += chunk
    os.close(read_end)
    os.close(proc_fd)
    os.close(ns_fd)
    _, status = os.waitpid(child, 0)
    if status != 0:
        raise Refused('the mount namespace of process %s cannot be entered or read (status %d); propagation cannot '
                      'be decided' % (pid, status))
    return data.decode('utf-8', 'surrogateescape')


def other_namespaces():
    """[(namespace, mountinfo text)] of every mount namespace other than this one, one read per namespace from its own
    root (namespace_text)."""
    try:
        own = os.readlink(posixpath.join(PROC, 'self', 'ns', 'mnt'))
    except OSError:
        raise ReadFailed('the own mount namespace cannot be read') from None
    found = {}
    for pid in sorted((name for name in os.listdir(PROC) if name.isdigit()), key=int):
        try:
            ns = os.readlink(posixpath.join(PROC, pid, 'ns', 'mnt'))
        except (FileNotFoundError, ProcessLookupError):
            continue  # the process ended between the listing and the read
        except OSError:
            raise ReadFailed('a mount namespace cannot be read') from None
        if ns == own or ns in found:
            continue
        text = namespace_text(pid)
        if text is not None:
            found[ns] = text
    return sorted(found.items())


def tree_files(path):
    """(dev, ino) of every regular file in the path's own filesystem, not crossing into another mount; lstat only.
    Files hidden under a mount are not seen while it is mounted; each check reads again as mounts go."""
    try:
        top = os.lstat(path).st_dev
    except OSError:
        raise ReadFailed('the path cannot be read') from None
    found, todo = set(), [path]
    while todo:
        try:
            entries = list(os.scandir(todo.pop()))
        except OSError:
            raise ReadFailed('a directory in the path cannot be listed') from None
        for entry in entries:
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                raise ReadFailed('an entry in the path cannot be read') from None
            kind = st.st_mode & 0o170000
            if kind == 0o040000 and st.st_dev == top:
                todo.append(entry.path)
            elif kind == 0o100000:
                found.add(('%d:%d' % (os.major(st.st_dev), os.minor(st.st_dev)), st.st_ino))
    return found


def receivers(group, everything):
    """Every mount that a mount event under a parent of peer group `group` propagates to: the group's peers and its
    slaves, and on through a slave's own peer group (sharedsubtree.txt)."""
    todo, seen, members = [group], set(), {}
    while todo:
        g = todo.pop()
        if g in seen:
            continue
        seen.add(g)
        for ns, row in everything:
            if row['peer'] == 'shared:' + g or row['master'] == 'master:' + g:
                members[(ns, row['id'])] = (ns, row)
                if row['peer']:
                    todo.append(row['peer'].split(':', 1)[1])
    return list(members.values())


def reached(row, own, everything, by_ns):
    """[(ns, row)] of the mounts an umount of host `row` takes with it by propagation: in every mount that receives
    from its parent's peer group, the mount at the same place (the parent's dentry), whatever its device. Each must
    be a copy of `row` (same MAJ:MIN and root); anything else there, or a relation that cannot be read, refuses
    before a step is printed (#130 review r2)."""
    parent = by_ns[own].get(row['parent'])
    if parent is None:
        raise Refused('the parent of mount %d is not in the mount table; propagation cannot be decided' % row['id'])
    if parent['peer'] is None:
        return []  # a parent in no peer group sends nothing
    place = posixpath.normpath(posixpath.join(parent['root'], posixpath.relpath(row['target'], parent['target'])))
    hits = []
    for ns, other in receivers(parent['peer'].split(':', 1)[1], everything):
        if (ns, other['id']) == (own, parent['id']):
            continue
        if other['dev'] != parent['dev']:
            raise Refused('mount %d receives from the parent of mount %d but is another filesystem; propagation '
                          'cannot be decided' % (other['id'], row['id']))
        if not under(place, other['root']):
            continue
        spot = posixpath.normpath(posixpath.join(other['target'], posixpath.relpath(place, other['root'])))
        for child in by_ns[ns].values():
            if child['parent'] != other['id'] or child['target'] != spot or (ns, child['id']) == (own, row['id']):
                continue
            if (child['dev'], child['root']) != (row['dev'], row['root']):
                raise Refused('an umount of mount %d would propagate to mount %d at %s (%s %s), which is not a copy '
                              'of it' % (row['id'], child['id'], child['target'], child['fstype'], child['dev']))
            hits.append((ns, child))
    return hits


def common(rows, loop_list, bind, devices, present=None, approved=None, others=None):
    """The rules table and check share; returns the copies in other namespaces (table records them):
    - this namespace's view is full;
    - a mount of the tree outside the path, in this namespace, refuses;
    - a loop device attached to any file in the tree must be a table device with its fields (#130 review r2);
    - an umount of each present table row may propagate only to copies of it, and every mount of the tree in another
      namespace must be such a copy of a present row, so the host's umounts take it along;
    - in check (approved given): every such copy is one the table recorded, with the same fields (#130 review r3).
      A recorded copy that is gone is fine."""
    if not full_view(rows):
        raise Refused('the mountinfo of this namespace is not a full view; run as root with the host root')
    devs, names = {d['dev'] for d in devices}, {d['name'] for d in devices}

    def related(row):
        return row['dev'] in devs or row['source'] in names \
            or (row['dev'] == bind['dev'] and under(row['root'], bind['root']))
    outside = sorted(row['target'] for row in rows if related(row) and not under(row['target'], PATH))
    if outside:
        raise Refused('the tree is also mounted outside the path: %s' % ', '.join(outside))
    files, by_name = tree_files(PATH), {d['name']: d for d in devices}
    for loop in loop_list.values():
        if (loop['back_dev'], loop['back_ino']) in files:
            table = by_name.get(loop['name'])
            if table is None or any(table[key] != loop[key] for key in ('dev', 'back_dev', 'back_ino')):
                raise Refused('%s is attached to a file in the tree and is not that table device' % loop['name'])
    own = 'this namespace'
    others = [(ns, mountinfo(text)) for ns, text in (other_namespaces() if others is None else others)]
    for ns, found in others:
        if not full_view(found):
            raise Refused('the view of mount namespace %s from its own root is not a full view' % ns)
    everything = [(own, row) for row in rows] + [(ns, row) for ns, found in others for row in found]
    by_ns = {own: {row['id']: row for row in rows}}
    by_ns.update({ns: {row['id']: row for row in found} for ns, found in others})
    table_rows = [bind] + [d[side] for d in devices for side in ('upper', 'lower')]
    covered = {}
    for row in table_rows:
        if present is None or row['id'] in present:
            covered.update({(ns, hit['id']): hit for ns, hit in reached(row, own, everything, by_ns)})
    for ns, found in others:
        for row in found:
            if related(row) and (ns, row['id']) not in covered:
                raise Refused('the tree is mounted in another mount namespace (%s at %s), and no umount of a present '
                              'table row propagates to it' % (ns, row['target']))
    copies = [{'ns': ns, 'row': hit} for (ns, _), hit in sorted(covered.items(), key=lambda item: item[0])
              if ns != own]
    if approved is not None:
        recorded = {(copy['ns'], copy['row']['id']): copy['row'] for copy in approved}
        for copy in copies:
            if recorded.get((copy['ns'], copy['row']['id'])) != copy['row']:
                raise Refused('mount %d in %s at %s is not a copy the table recorded'
                              % (copy['row']['id'], copy['ns'], copy['row']['target']))
    return copies


def depth(row):
    return row['target'].count('/')


def build_table(count, mountinfo_text, losetup_text, others=None):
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
    copies = common(rows, loop_list, bind, devices, others=others)
    return {'path': PATH, 'bind': bind, 'bind_parent': parent['id'], 'devices': devices, 'copies': copies}


def table_lines(table):
    bind = table['bind']
    yield 'self-bind: id %d parent %d dev %s root %s %s %s' % (bind['id'], bind['parent'], bind['dev'], bind['root'],
                                                                 bind['fstype'], bind['peer'] or 'private')
    for d in table['devices']:
        yield ('%s %s autoclear %d backing %s (%s ino %d) target %s %s: upper id %d parent %d, lower id %d parent %d'
               % (d['name'], d['dev'], d['autoclear'], posixpath.relpath(d['backing'], table['path']), d['back_dev'],
                  d['back_ino'], posixpath.relpath(d['upper']['target'], table['path']), d['upper']['peer'],
                  d['upper']['id'], d['upper']['parent'], d['lower']['id'], d['lower']['parent']))
    for copy in table['copies']:
        row = copy['row']
        yield ('copy in %s: id %d parent %d target %s dev %s root %s %s' % (
            copy['ns'], row['id'], row['parent'], row['target'], row['dev'], row['root'],
            ' '.join(tag for tag in (row['peer'], row['master']) if tag) or 'private'))
    yield '%d devices, %d mount entries under the path plus the self-bind' % (len(table['devices']),
                                                                             2 * len(table['devices']))
    yield '%d copies in %d other mount namespaces, taken along by the host umounts' % (
        len(table['copies']), len({copy['ns'] for copy in table['copies']}))


def umount(row, what):
    return 'STEP: %s, mount %d' % (what, row['id']), 'NEXT: umount -- %s' % shlex.quote(row['target'])


def next_step(table, mountinfo_text, losetup_text, others=None):
    """(state lines, STEP line, line to act on) for the live state against the table, or Refused."""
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
    common(rows, loop_list, bind, devices, present, table['copies'], others)
    expected = ('name', 'dev', 'back_dev', 'back_ino', 'autoclear')
    states, release = [], None
    for d in devices:
        up, low = d['upper']['id'] in present, d['lower']['id'] in present
        attached = loop_list.get(d['name'])
        if attached is not None and any(attached[key] != d[key] for key in expected):
            raise Refused('%s is attached with other fields than the table' % d['name'])
        if up and not low:
            raise Refused('the lower mount of %s is gone while its upper is still there' % d['name'])
        if (up or low) and attached is None:
            raise Refused('%s is detached while still mounted' % d['name'])
        if up and bind['id'] not in present:
            raise Refused('the self-bind is gone while an upper mount of %s is there' % d['name'])
        states.append('%s upper %s lower %s %s' % (d['name'], 'mounted' if up else 'gone', 'mounted' if low else 'gone',
                                                  'attached' if attached else 'detached'))
        if not up and not low and attached is not None and release is None:
            release = (('STEP: release %s (AUTOCLEAR 0, every mount gone)' % d['name'],
                        'NEXT: losetup -d %s' % d['name']) if d['autoclear'] == 0 else
                       ('STEP: %s has every mount gone and AUTOCLEAR 1' % d['name'],
                        'WAIT: %s is still attached; the kernel detaches it. Read again' % d['name']))
    states.append('self-bind %s' % ('mounted' if bind['id'] in present else 'gone'))
    if release:
        return (states,) + release
    uppers = sorted((d['upper'] for d in devices if d['upper']['id'] in present),
                    key=lambda r: (-depth(r), r['target']))
    if uppers:
        return (states,) + umount(uppers[0], 'upper')
    if bind['id'] in present:
        return (states,) + umount(bind, 'self-bind')
    lowers = sorted((d['lower'] for d in devices if d['lower']['id'] in present),
                    key=lambda r: (-depth(r), r['target']))
    if lowers:
        return (states,) + umount(lowers[0], 'lower')
    return states, 'STEP: none left', 'DONE: nothing of the tree is mounted anywhere, no table device attached'


def snapshot():
    """One read of everything: this namespace's mountinfo, the loop list, every other namespace's mountinfo."""
    try:
        with open('/proc/self/mountinfo', encoding='utf-8', errors='surrogateescape') as stream:
            mount_text = stream.read()
        done = subprocess.run(LOSETUP, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False)
    except (OSError, subprocess.SubprocessError):
        raise ReadFailed('mountinfo or the loop list could not be read') from None
    if done.returncode != 0:
        raise ReadFailed('losetup rc %d' % done.returncode)
    return mount_text, done.stdout.decode('utf-8', 'surrogateescape'), other_namespaces()


def stable(read):
    """Two reads one after the other must be identical; a table changing meanwhile is not judged (#130 review r4)."""
    first, second = read(), read()
    if first != second:
        raise Refused('the mount tables or the loop list changed between two reads; read again later')
    return first


def read_live(outdir):
    """Read everything twice (stable), keep it in a new OUTDIR, and return it."""
    mount_text, loop_text, others = stable(snapshot)
    try:
        os.mkdir(outdir, 0o700)
    except OSError:
        raise ReadFailed('OUTDIR must be a new directory') from None
    files = [('mountinfo.txt', mount_text), ('losetup.txt', loop_text)]
    files += [('ns-%s.txt' % re.sub(r'[^0-9A-Za-z]+', '-', ns).strip('-'), text) for ns, text in others]
    for name, text in files:
        with open(os.path.join(outdir, name), 'x', encoding='utf-8', errors='surrogateescape') as stream:
            stream.write(text)
    return mount_text, loop_text, others


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    try:
        if len(argv) == 3 and argv[0] == 'table' and argv[1].isdigit() and int(argv[1]) > 0:
            mount_text, loop_text, others = read_live(argv[2])
            table = build_table(int(argv[1]), mount_text, loop_text, others)
            data = (json.dumps(table, indent=1, sort_keys=True) + '\n').encode()
            with open(os.path.join(argv[2], 'table.json'), 'xb') as stream:
                stream.write(data)
            for line in table_lines(table):
                print(line)
            print('table.json sha256 %s' % hashlib.sha256(data).hexdigest())
            return 0
        if len(argv) == 4 and argv[0] == 'check' and SHA256.fullmatch(argv[2]):
            with open(argv[1], 'rb') as stream:
                data = stream.read()
            if hashlib.sha256(data).hexdigest() != argv[2]:
                raise Refused('the table is not the approved one (sha256 differs)')
            table = json.loads(data)
            if table.get('path') != PATH:
                raise Refused('the table is for another path')
            mount_text, loop_text, others = read_live(argv[3])
            states, step, action = next_step(table, mount_text, loop_text, others)
            for line in states:
                print(line)
            print(step)
            print(action)
            return 0
    except Refused as refused:
        print('REFUSED: %s' % refused)
        return 1
    except (ReadFailed, OSError, ValueError, KeyError, TypeError) as failed:
        print('FAILED: %s' % (failed if isinstance(failed, ReadFailed) else 'a read failed or the table is malformed'))
        return 2
    print('usage: table COUNT OUTDIR | check TABLE SHA256 OUTDIR')
    return 2


if __name__ == '__main__':
    sys.exit(main())
