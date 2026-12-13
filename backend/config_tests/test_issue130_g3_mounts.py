"""#130: ④7's G3 table read from mountinfo, with production's shape (#124 comment 7644883209): a self-bind of the path
(shared:1) and, per loop device, one mount under the self-bind and its propagated copy under the bind's parent in one
peer group; backing files matched by BACK-MAJ:MIN and BACK-INO, since losetup prints container-relative names.

The backing files are real files in tmp_path, so their device and inode come from the kernel as on the node. The
kernel's umount propagation itself is production-only: both outcomes (the lower entry gone with its upper, or left
until the bind is gone) are fed in here.
"""
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess

import pytest

from ops import issue124_g3_mounts as g3

ROOT_ID, BIND_ID = 149, 105


class Node:
    """A node's mount table and loop list, with production's G5 shape."""

    def __init__(self, path, ids=2, autoclear=1):
        self.path, self.rows, self.loops, self.devices = path, {}, {}, []
        self.add(ROOT_ID, 1, '252:0', '/', '/', 'xfs', '/dev/mapper/ocivolume-root', 'shared:1')
        self.add(BIND_ID, ROOT_ID, '252:0', path, path, 'xfs', '/dev/mapper/ocivolume-root', 'shared:1')
        self.add(40, ROOT_ID, '8:1', '/', '/boot', 'xfs', '/dev/sda1', 'shared:5')
        self.add(41, ROOT_ID, '7:99', '/', '/snap/core', 'squashfs', '/dev/loop99', 'shared:6')
        self.loops['/dev/loop99'] = '/dev/loop99 7:99 8:1 77 1'
        k = 0
        for i in range(ids):
            os.makedirs(os.path.join(path, 'u%d' % i))
            for kind in ('control', 'native'):
                backing = os.path.join(path, 'u%d' % i, kind + '.ext4')
                with open(backing, 'w'):
                    pass
                st = os.stat(backing)
                target = os.path.join(path, 'u%d' % i, kind)
                upper, lower = 1000 + 2 * k + 1, 1000 + 2 * k
                self.add(upper, BIND_ID, '7:%d' % k, '/', target, 'ext4', '/dev/loop%d' % k, 'shared:%d' % (500 + k))
                self.add(lower, ROOT_ID, '7:%d' % k, '/', target, 'ext4', '/dev/loop%d' % k, 'shared:%d' % (500 + k))
                self.loops['/dev/loop%d' % k] = '/dev/loop%d 7:%d %d:%d %d %d' % (
                    k, k, os.major(st.st_dev), os.minor(st.st_dev), st.st_ino, autoclear)
                self.devices.append({'name': '/dev/loop%d' % k, 'upper': upper, 'lower': lower, 'target': target})
                k += 1

    def add(self, mid, parent, dev, root, target, fstype, source, peer):
        tags = (' ' + peer) if peer else ''
        self.rows[mid] = '%d %d %s %s %s rw,relatime%s - %s %s rw' % (
            mid, parent, dev, root.replace(' ', '\\040'), target.replace(' ', '\\040'), tags, fstype, source)

    def mountinfo(self):
        return '\n'.join(self.rows[mid] for mid in sorted(self.rows)) + '\n'

    def losetup(self):
        return ''.join(line + '\n' for _, line in sorted(self.loops.items()))


@pytest.fixture
def node(tmp_path, monkeypatch):
    path = str(tmp_path / 'var' / 'lib' / 'anxious-lookout' / 'user-runners')
    monkeypatch.setattr(g3, 'PATH', path)
    proc = tmp_path / 'proc'
    for pid, ns in (('self', 'mnt:[1]'), ('1', 'mnt:[1]'), ('7', 'mnt:[1]')):
        (proc / pid / 'ns').mkdir(parents=True)
        (proc / pid / 'ns' / 'mnt').symlink_to(ns)
    (proc / 'self' / 'ns' / 'user').symlink_to(g3.INIT_USER_NS)
    (proc / 'self' / 'ns' / 'pid').symlink_to(g3.INIT_PID_NS)
    (proc / 'self' / 'status').write_text('Name:\tpython\nCapEff:\t000001ffffffffff\n')
    monkeypatch.setattr(g3, 'PROC', str(proc))
    monkeypatch.setattr(g3, 'SELINUX_ENFORCE', str(tmp_path / 'no-selinux' / 'enforce'))
    (tmp_path / 'securityfs').mkdir()
    (tmp_path / 'securityfs' / 'lsm').write_text('lockdown,capability,yama,integrity,landlock')
    monkeypatch.setattr(g3, 'LSM_LIST', str(tmp_path / 'securityfs' / 'lsm'))
    entered = []

    def namespace_text(pid):
        """The view from the namespace's own root: `entered` where a test sets one apart from the process's own
        view, else its mountinfo."""
        entered.append(pid)
        for name in ('entered', 'mountinfo'):
            if (proc / pid / name).exists():
                return (proc / pid / name).read_text()
        raise AssertionError('no view for %s' % pid)

    def list_namespaces():
        """The kernel's list in this fake: this namespace, then every namespace a pid directory's ns/mnt names
        (handle: the first such pid). Threads (task/) and descriptors (fd/) are only for the cross-check."""
        own = os.readlink(proc / 'self' / 'ns' / 'mnt')
        yield own, None
        seen = {own}
        for pid in sorted((d.name for d in proc.iterdir() if d.name.isdigit()), key=int):
            ns = os.readlink(proc / pid / 'ns' / 'mnt')
            if ns not in seen:
                seen.add(ns)
                yield ns, pid
    monkeypatch.setattr(g3, 'namespace_text', namespace_text)
    monkeypatch.setattr(g3, 'list_namespaces', list_namespaces)

    def make(**kwargs):
        return Node(path, **kwargs)
    make.proc, make.entered = proc, entered
    return make


def table_of(n, count=4):
    return json.loads(json.dumps(g3.build_table(count, n.mountinfo(), n.losetup())))


def test_production_shape_gives_the_table(node):
    n = node()
    table = table_of(n)
    assert table['bind']['id'] == BIND_ID and table['bind_parent'] == ROOT_ID and table['bind']['peer'] == 'shared:1'
    assert [d['name'] for d in table['devices']] == ['/dev/loop0', '/dev/loop1', '/dev/loop2', '/dev/loop3']
    first = table['devices'][0]
    assert first['backing'] == os.path.join(g3.PATH, 'u0', 'control.ext4') and first['autoclear'] == 1
    assert (first['upper']['parent'], first['lower']['parent']) == (BIND_ID, ROOT_ID)
    assert first['upper']['peer'] == first['lower']['peer'] == 'shared:500'
    lines = list(g3.table_lines(table))
    assert lines[0].startswith('self-bind: id 105 parent 149 dev 252:0') and lines[-2].startswith('4 devices, 8 mount')
    assert lines[-1] == '0 copies in 0 other mount namespaces, taken along by the host umounts'
    assert 'backing u0/control.ext4' in lines[1] and 'upper id 1001 parent 105, lower id 1000 parent 149' in lines[1]


def test_cli_table_writes_the_reads_and_the_table(node, tmp_path, monkeypatch, capsys):
    n = node()

    def live(outdir):
        os.mkdir(outdir)
        return n.mountinfo(), n.losetup(), None  # None: the other namespaces from the fake /proc
    monkeypatch.setattr(g3, 'read_live', live)
    out = str(tmp_path / 'g3')
    assert g3.main(['table', '4', out]) == 0
    assert json.load(open(os.path.join(out, 'table.json')))['devices'][3]['name'] == '/dev/loop3'
    printed = capsys.readouterr().out.splitlines()
    assert printed[-3] == '4 devices, 8 mount entries under the path plus the self-bind'
    digest = hashlib.sha256(open(os.path.join(out, 'table.json'), 'rb').read()).hexdigest()
    assert printed[-1] == 'table.json sha256 ' + digest
    assert g3.main(['table', '4', out]) == 2  # OUTDIR must be new: the fake mkdir fails
    assert g3.main(['table', '0', str(tmp_path / 'g4')]) == 2 and g3.main(['bogus']) == 2


def refuse(n, count=4, match=None):
    with pytest.raises(g3.Refused, match=match):
        g3.build_table(count, n.mountinfo(), n.losetup())


def test_another_count_refuses(node):
    refuse(node(), count=16)


def test_a_device_with_one_entry_refuses(node):
    n = node()
    del n.rows[n.devices[1]['lower']]
    refuse(n)


def test_a_third_entry_refuses(node):
    n = node()
    n.add(1500, BIND_ID, '7:0', '/', n.devices[0]['target'], 'ext4', '/dev/loop0', 'shared:500')
    refuse(n)


def test_a_mount_under_a_loop_mount_refuses(node):
    n = node()
    n.add(1600, n.devices[0]['upper'], '0:50', '/', n.devices[0]['target'] + '/tmp', 'tmpfs', 'tmpfs', None)
    refuse(n)


def test_a_device_also_mounted_outside_the_path_refuses(node):
    n = node()
    n.add(1700, ROOT_ID, '7:2', '/', '/mnt/copy', 'ext4', '/dev/loop2', None)
    refuse(n)


def test_a_device_mounted_in_another_namespace_refuses(node):
    n = node()
    (node.proc / '9' / 'ns').mkdir(parents=True)
    (node.proc / '9' / 'ns' / 'mnt').symlink_to('mnt:[2]')
    (node.proc / '9' / 'mountinfo').write_text('2990 2989 0:90 / / rw - overlay overlay rw\n3000 2990 7:1 / /work rw shared:9 - ext4 /dev/loop1 rw\n')
    refuse(n)


def test_another_namespace_without_table_devices_is_fine(node):
    n = node()
    (node.proc / '9' / 'ns').mkdir(parents=True)
    (node.proc / '9' / 'ns' / 'mnt').symlink_to('mnt:[2]')
    (node.proc / '9' / 'mountinfo').write_text('2990 2989 0:90 / / rw - overlay overlay rw\n3000 2990 7:99 / /snap rw - squashfs /dev/loop99 rw\n')
    assert len(table_of(n)['devices']) == 4


def test_backing_matched_by_inode_not_by_name(node):
    n = node()
    name, dev, back, ino, auto = n.loops['/dev/loop1'].split()
    n.loops['/dev/loop1'] = ' '.join([name, dev, back, str(int(ino) + 100000), auto])
    refuse(n)


def test_backing_on_another_device_refuses(node):
    n = node()
    name, dev, back, ino, auto = n.loops['/dev/loop1'].split()
    n.loops['/dev/loop1'] = ' '.join([name, dev, '259:7', ino, auto])
    refuse(n)


def test_a_device_not_in_the_loop_list_refuses(node):
    n = node()
    del n.loops['/dev/loop3']
    refuse(n)


def test_a_second_loop_device_on_a_table_backing_refuses(node):
    n = node()
    _, _, back, ino, _ = n.loops['/dev/loop0'].split()
    n.loops['/dev/loop9'] = '/dev/loop9 7:9 %s %s 1' % (back, ino)
    refuse(n)


def test_peer_groups_that_differ_refuse(node):
    n = node()
    d = n.devices[0]
    n.add(d['lower'], ROOT_ID, '7:0', '/', d['target'], 'ext4', '/dev/loop0', 'shared:777')
    refuse(n)


def test_a_bind_of_something_else_refuses(node):
    n = node()
    n.add(BIND_ID, ROOT_ID, '252:0', '/srv/other', g3.PATH, 'xfs', '/dev/mapper/ocivolume-root', 'shared:1')
    refuse(n)


def test_a_bind_from_another_filesystem_refuses(node):
    n = node()
    n.add(BIND_ID, ROOT_ID, '253:3', g3.PATH, g3.PATH, 'xfs', '/dev/mapper/other', 'shared:1')
    refuse(n)


def test_a_non_ext4_or_partial_loop_mount_refuses(node):
    n = node()
    d = n.devices[2]
    n.add(d['upper'], BIND_ID, '7:2', '/sub', d['target'], 'ext4', '/dev/loop2', 'shared:502')
    refuse(n)


def test_a_symlinked_backing_file_refuses(node, tmp_path):
    n = node()
    victim = os.path.join(g3.PATH, 'u1', 'native.ext4')
    os.unlink(victim)
    os.symlink(str(tmp_path / 'elsewhere'), victim)
    refuse(n)


def test_a_path_with_spaces_is_read_from_the_octal_escapes(node):
    rows = g3.mountinfo('5 1 7:0 / /a\\040b rw shared:3 - ext4 /dev/loop0 rw\n')
    assert rows[0]['target'] == '/a b' and rows[0]['peer'] == 'shared:3'
    with pytest.raises(g3.ReadFailed):
        g3.mountinfo('5 1 7:0 / /a rw shared:3 ext4 /dev/loop0 rw\n')
    with pytest.raises(g3.ReadFailed):
        g3.loops('/dev/loop0 7:0 252:0 12 yes\n')


# --- check: one step at a time ------------------------------------------------------------------------------------

def run(n, table):
    return g3.next_step(table, n.mountinfo(), n.losetup())


def umount(n, step, action):
    """Apply a NEXT umount line to the fake node: the mount the STEP line names, at that target, goes."""
    words = shlex.split(action[len('NEXT: '):])
    assert action.startswith('NEXT: ') and words[:2] == ['umount', '--'] and len(words) == 3
    mid = int(step.rsplit('mount ', 1)[1])
    assert n.rows[mid].split(' ')[4] == words[2]
    del n.rows[mid]
    return mid


def detach_if_free(n):
    """AUTOCLEAR 1: the kernel detaches a device when its last mount goes."""
    for d in n.devices:
        if d['upper'] not in n.rows and d['lower'] not in n.rows:
            n.loops.pop(d['name'], None)


@pytest.mark.parametrize('propagates', [False, True])
def test_the_steps_reach_done_with_either_umount_propagation(node, propagates):
    n = node()
    table = table_of(n)
    steps = []
    for _ in range(20):
        states, step, action = run(n, table)
        steps.append(step)
        if action.startswith('DONE'):
            break
        mid = umount(n, step, action)
        if propagates:  # the propagated copy goes with the upper entry
            for d in n.devices:
                if d['upper'] == mid:
                    del n.rows[d['lower']]
        detach_if_free(n)
    assert steps[-1] == 'STEP: none left'
    kinds = [step[len('STEP: '):].split(',')[0] for step in steps[:-1]]
    if propagates:
        assert kinds == ['upper'] * 4 + ['self-bind']
    else:
        assert kinds == ['upper'] * 4 + ['self-bind'] + ['lower'] * 4
    assert sorted(n.rows) == [40, 41, ROOT_ID] and sorted(n.loops) == ['/dev/loop99']


def test_autoclear_1_still_attached_says_wait(node):
    n = node()
    table = table_of(n)
    d = n.devices[0]
    del n.rows[d['upper']], n.rows[d['lower']]
    _, step, action = run(n, table)
    assert action.startswith('WAIT: /dev/loop0 is still attached') and 'AUTOCLEAR 1' in step


def test_autoclear_0_gets_losetup_d_after_its_last_mount(node):
    n = node(autoclear=0)
    table = table_of(n)
    d = n.devices[0]
    del n.rows[d['upper']]
    assert run(n, table)[2].startswith('NEXT: umount -- ')  # the lower is still mounted: no detach yet
    del n.rows[d['lower']]
    assert run(n, table)[2] == 'NEXT: losetup -d /dev/loop0'


def check_refuses(n, table, match=None):
    with pytest.raises(g3.Refused, match=match):
        run(n, table)


def test_a_lower_gone_before_its_upper_refuses(node):
    n = node()
    table = table_of(n)
    del n.rows[n.devices[1]['lower']]
    check_refuses(n, table)


def test_the_bind_gone_while_an_upper_is_there_refuses(node):
    n = node()
    table = table_of(n)
    del n.rows[BIND_ID]
    check_refuses(n, table)


def test_a_new_mount_under_the_path_refuses(node):
    n = node()
    table = table_of(n)
    n.add(1900, BIND_ID, '0:60', '/', os.path.join(g3.PATH, 'u0', 'new'), 'tmpfs', 'tmpfs', None)
    check_refuses(n, table)


def test_a_reused_mount_id_refuses(node):
    n = node()
    table = table_of(n)
    d = n.devices[0]
    del n.rows[d['upper']]
    n.add(d['upper'], BIND_ID, '7:0', '/', d['target'], 'ext4', '/dev/loop0', 'shared:999')
    check_refuses(n, table)


def test_a_device_detached_while_mounted_refuses(node):
    n = node()
    table = table_of(n)
    del n.loops['/dev/loop2']
    check_refuses(n, table)


def test_a_device_name_reattached_to_another_file_refuses(node):
    n = node()
    table = table_of(n)
    d = n.devices[3]
    del n.rows[d['upper']], n.rows[d['lower']]
    n.loops['/dev/loop3'] = '/dev/loop3 7:3 252:0 4242 1'
    check_refuses(n, table)


def test_cli_check_prints_states_and_next(node, tmp_path, monkeypatch, capsys):
    n = node()
    path = tmp_path / 'table.json'
    path.write_text(json.dumps(table_of(n)))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()

    def live(outdir):
        os.mkdir(outdir)
        return n.mountinfo(), n.losetup(), None  # None: the other namespaces from the fake /proc
    monkeypatch.setattr(g3, 'read_live', live)
    assert g3.main(['check', str(path), digest, str(tmp_path / 'c1')]) == 0
    out = capsys.readouterr().out.splitlines()
    assert out[0] == '/dev/loop0 upper mounted lower mounted attached' and out[-3] == 'self-bind mounted'
    assert out[-2:] == ['STEP: upper, mount 1001', 'NEXT: umount -- %s' % os.path.join(g3.PATH, 'u0', 'control')]
    assert g3.main(['check', str(path), '0' * 64, str(tmp_path / 'c2')]) == 1  # not the approved table
    assert 'not the approved one' in capsys.readouterr().out
    assert g3.main(['check', str(path), digest[:63], str(tmp_path / 'c3')]) == 2
    other = json.loads(path.read_text())
    other['path'] = '/elsewhere'
    path.write_text(json.dumps(other))
    assert g3.main(['check', str(path), hashlib.sha256(path.read_bytes()).hexdigest(), str(tmp_path / 'c4')]) == 1


# --- #130 review: other views of the tree, hard links, a runnable NEXT line ---------------------------------------

def other_ns(node, pid, text, ns=None):
    (node.proc / pid / 'ns').mkdir(parents=True)
    (node.proc / pid / 'ns' / 'mnt').symlink_to('mnt:[%s]' % (ns or pid))
    (node.proc / pid / 'mountinfo').write_text(text)


@pytest.mark.parametrize('root', ['', '/u0', '/u0/native'])
def test_an_alias_of_the_tree_refuses_the_table(node, root):
    n = node()
    n.add(1800, ROOT_ID, '252:0', g3.PATH + root, '/mnt/alias', 'xfs', '/dev/mapper/ocivolume-root', 'shared:40')
    refuse(n)


@pytest.mark.parametrize('root', ['/', '/srv/data', '/var/lib/anxious-lookout', '/var/lib/anxious-lookout/user-runners2'])
def test_other_views_of_the_same_filesystem_outside_the_tree_are_fine(node, root):
    n = node()
    n.add(1800, ROOT_ID, '252:0', root, '/srv', 'xfs', '/dev/mapper/ocivolume-root', 'shared:41')
    n.add(1801, ROOT_ID, '253:1', g3.PATH, '/data', 'xfs', '/dev/mapper/other', None)  # another filesystem
    assert len(table_of(n)['devices']) == 4


def test_an_alias_left_when_the_rest_is_gone_refuses_instead_of_done(node):
    n = node()
    table = table_of(n)
    for d in n.devices:
        del n.rows[d['upper']], n.rows[d['lower']]
        del n.loops[d['name']]
    del n.rows[BIND_ID]
    assert run(n, table)[2].startswith('DONE')
    n.add(1800, ROOT_ID, '252:0', g3.PATH + '/u1', '/mnt/alias', 'xfs', '/dev/mapper/ocivolume-root', None)
    check_refuses(n, table)


def test_an_alias_in_another_namespace_refuses(node):
    n = node()
    other_ns(node, '9', '2990 2989 0:90 / / rw - overlay overlay rw\n3000 2990 252:0 %s /host-runners rw - xfs /dev/mapper/ocivolume-root rw\n' % g3.PATH)
    refuse(n)


def slave_copies(n, rows, receiving=True, extra=()):
    """Another namespace's copy of the host tree, as a systemd private namespace: its root and every copied row are
    slaves (master:N) of the host's peer groups, with the same parents as on the host. receiving=False makes the
    copied root and bind private, so the host's umounts do not reach their children."""
    ids = {ROOT_ID: 2000}
    lines = ['2000 1999 252:0 / / rw%s - xfs /dev/mapper/ocivolume-root rw' % (' master:1' if receiving else '')]
    for i, mid in enumerate([BIND_ID] + [m for m in rows if m != BIND_ID]):
        ids[mid] = 2001 + i
    for mid in [BIND_ID] + [m for m in rows if m != BIND_ID]:
        f = n.rows[mid].split(' ')
        peer = [t for t in f[6:f.index('-')] if t.startswith('shared:')][0]
        tags = ['master:' + peer.split(':')[1]] if receiving or mid != BIND_ID else []
        lines.append(' '.join([str(ids[mid]), str(ids[int(f[1])])] + f[2:6] + tags + ['-'] + f[f.index('-') + 1:]))
    return '\n'.join(list(lines) + list(extra)) + '\n'


def test_propagation_copies_in_another_namespace_are_fine_until_their_row_goes(node):
    n = node()
    copies = [BIND_ID] + [d[side] for d in n.devices for side in ('upper', 'lower')]
    other_ns(node, '9', slave_copies(n, copies))
    table = table_of(n)
    assert run(n, table)[2].startswith('NEXT: umount -- ')
    del n.rows[n.devices[0]['upper']], n.rows[n.devices[0]['lower']]  # the host's umount went, the copy stayed
    check_refuses(n, table)


def test_copies_under_parents_that_receive_nothing_refuse(node):
    """#130 review r2 (1): the child's own master:N does not matter; its parent must receive the host's umount."""
    n = node()
    other_ns(node, '9', slave_copies(n, [d[side] for d in n.devices for side in ('upper', 'lower')], receiving=False))
    refuse(n, match='no umount of a present table row propagates to it')


def test_another_device_at_a_place_the_umount_reaches_refuses_in_another_namespace(node):
    """#130 review r2 (2): a tmpfs at a loop target under a receiving root copy would be unmounted too."""
    n = node()
    target = n.devices[1]['target']
    other_ns(node, '9', slave_copies(n, [], extra=['2100 2000 0:77 / %s rw - tmpfs tmpfs rw' % target]))
    refuse(n, match='would propagate to mount 2100')


def test_another_device_at_a_place_the_umount_reaches_refuses_in_this_namespace(node):
    n = node()
    n.add(1850, ROOT_ID, '252:0', '/', '/mnt/rootview', 'xfs', '/dev/mapper/ocivolume-root', 'shared:1')
    n.add(1851, 1850, '0:78', '/', '/mnt/rootview' + n.devices[2]['target'], 'tmpfs', 'tmpfs', None)
    refuse(n, match='would propagate to mount 1851')


def test_the_same_check_stops_a_step_after_the_table(node):
    n = node()
    table = table_of(n)
    target = n.devices[0]['target']
    other_ns(node, '9', slave_copies(n, [], extra=['2100 2000 0:77 / %s rw - tmpfs tmpfs rw' % target]))
    check_refuses(n, table, match='would propagate to mount 2100')


def test_a_receiving_mount_of_another_filesystem_cannot_be_decided(node):
    n = node()
    n.add(1860, ROOT_ID, '253:9', '/', '/mnt/odd', 'xfs', '/dev/mapper/odd', 'shared:1')
    refuse(n, match='propagation cannot be decided')


def test_a_receiving_mount_whose_root_misses_the_place_is_fine(node):
    n = node()
    n.add(1870, ROOT_ID, '252:0', '/srv/data', '/srv', 'xfs', '/dev/mapper/ocivolume-root', 'shared:1')
    n.add(1871, 1870, '0:79', '/', '/srv/cache', 'tmpfs', 'tmpfs', None)
    assert len(table_of(n)['devices']) == 4


# --- #130 review r2: every loop device on a file of the tree is a table device ---------------------------------

def extra_loop(n, relative, name='/dev/loop9'):
    file = os.path.join(g3.PATH, relative)
    os.makedirs(os.path.dirname(file), exist_ok=True)
    with open(file, 'w'):
        pass
    st = os.stat(file)
    n.loops[name] = '%s 7:9 %d:%d %d 1' % (name, os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)


@pytest.mark.parametrize('relative', ['u5/control.ext4', 'u0/notes.img', 'u1/deep/er/x.ext4'])
def test_an_unmounted_loop_on_a_file_of_the_tree_refuses_the_table(node, relative):
    n = node()
    extra_loop(n, relative)
    refuse(n, match='loop9 is attached to a file in the tree')


def test_an_unmounted_loop_attached_after_the_table_refuses_the_check(node):
    n = node()
    table = table_of(n)
    extra_loop(n, 'u5/control.ext4')
    check_refuses(n, table, match='loop9 is attached to a file in the tree')


def test_an_unmounted_loop_left_at_the_end_refuses_instead_of_done(node):
    n = node()
    table = table_of(n)
    for d in n.devices:
        del n.rows[d['upper']], n.rows[d['lower']]
        del n.loops[d['name']]
    del n.rows[BIND_ID]
    assert run(n, table)[2].startswith('DONE')
    extra_loop(n, 'u0/control.ext4.bak')
    check_refuses(n, table, match='loop9 is attached to a file in the tree')


def test_a_loop_on_a_file_outside_the_tree_is_fine(node, tmp_path):
    n = node()
    outside = tmp_path / 'elsewhere.img'
    outside.write_text('')
    st = os.stat(outside)
    n.loops['/dev/loop9'] = '/dev/loop9 7:9 %d:%d %d 1' % (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino)
    assert len(table_of(n)['devices']) == 4


def test_hard_linked_backing_files_refuse(node):
    n = node()
    os.mkdir(os.path.join(g3.PATH, 'u9'))  # a second name for loop0's backing; every device still has its file
    os.link(os.path.join(g3.PATH, 'u0', 'control.ext4'), os.path.join(g3.PATH, 'u9', 'control.ext4'))
    refuse(n)


@pytest.mark.parametrize('target', ['/var/lib/anxious-lookout/user-runners/u 1/native', "/x/it's/(a)", '/x/$(id)/;'])
def test_next_is_one_runnable_command(target):
    step, action = g3.umount({'id': 7, 'target': target}, 'upper')
    command = action[len('NEXT: '):]
    assert step == 'STEP: upper, mount 7' and shlex.split(command) == ['umount', '--', target]
    if shutil.which('bash'):
        assert subprocess.run(['bash', '-n', '-c', command]).returncode == 0


# --- #130 review r3: a full view per namespace, and the copies in the approved table -----------------------------

def chroot_view(full_text, keep):
    """What a process chrooted below '/' shows: only the rows it reaches, targets re-rooted, no row at '/'."""
    out = []
    for line in full_text.splitlines():
        f = line.split(' ')
        if f[4].startswith(keep + '/'):
            f[4] = f[4][len(keep):]
            out.append(' '.join(f))
    return '\n'.join(out) + ('\n' if out else '')


@pytest.mark.parametrize('chroot_first', [True, False])
def test_a_process_chrooted_to_a_mount_root_does_not_hide_the_namespace(node, chroot_first):
    """#130 review r4: a process chrooted to a mount's root shows one row at '/', which looks whole. The tool never
    uses a process's own view: it enters the namespace, whose root view holds the tmpfs the umount would reach."""
    n = node()
    target = n.devices[1]['target']
    full = slave_copies(n, [], extra=['2100 2000 0:77 / %s rw - tmpfs tmpfs rw' % target])
    one_row = '2001 2000 252:0 %s / rw master:1 - xfs /dev/mapper/ocivolume-root rw\n' % g3.PATH
    assert g3.full_view(g3.mountinfo(one_row))  # why a process's own view cannot be trusted
    pids = ('11', '12') if chroot_first else ('12', '11')
    other_ns(node, pids[0], one_row, ns='50')
    other_ns(node, pids[1], full, ns='50')
    for pid in pids:
        (node.proc / pid / 'entered').write_text(full)  # setns gives the same view whichever process it came from
    refuse(n, match='would propagate to mount 2100')
    assert len([pid for pid in node.entered if pid in pids]) == 1  # one entry per namespace, whichever pid


def test_a_namespace_root_view_that_is_not_whole_refuses(node):
    n = node()
    other_ns(node, '11', '2001 2000 252:0 %s /x rw master:1 - xfs /dev/mapper/ocivolume-root rw\n' % g3.PATH)
    refuse(n, match='from its own root is not a full view')


def test_this_namespace_must_be_a_full_view(node):
    n = node()
    n.add(1990, 7777, '0:91', '/', '/stray', 'tmpfs', 'tmpfs', None)  # a second row without a visible parent
    refuse(n, match='not a full view')


def test_two_reads_must_agree():
    """#130 review r4: a snapshot that changes between two reads (two views of one mount disagreeing included) is
    not judged."""
    answers = iter([('a', 'l', [('mnt:[1]', 'x')]), ('a', 'l', [('mnt:[1]', 'y')])])
    with pytest.raises(g3.Refused, match='changed between two reads'):
        g3.stable(lambda: next(answers))
    same = ('a', 'l', [('mnt:[1]', 'x')])
    assert g3.stable(lambda: same) == same


def test_the_real_namespace_entry_reads_or_refuses():
    """The real fork/setns path, on this process's own namespace. Without CAP_SYS_ADMIN (the unit container) setns
    is refused and so is the read; with it, the view must parse as a whole namespace."""
    try:
        text = g3.namespace_text(str(os.getpid()))
    except g3.Refused as refused:
        assert 'cannot be entered or read' in str(refused)
    else:
        assert g3.full_view(g3.mountinfo(text))


def test_copies_are_recorded_in_the_table_and_printed(node):
    n = node()
    rows = [d[side] for d in n.devices for side in ('upper', 'lower')]
    other_ns(node, '9', slave_copies(n, rows))
    table = table_of(n)
    assert len(table['copies']) == 9 and {c['ns'] for c in table['copies']} == {'mnt:[9]'}
    assert {c['row']['id'] for c in table['copies']} == set(range(2001, 2010))
    lines = list(g3.table_lines(table))
    assert lines[-1] == '9 copies in 1 other mount namespaces, taken along by the host umounts'
    assert sum(line.startswith('copy in mnt:[9]: id ') for line in lines) == 9


def test_a_copy_added_after_the_table_refuses(node):
    n = node()
    table = table_of(n)
    assert table['copies'] == []
    other_ns(node, '9', slave_copies(n, [n.devices[0]['upper'], n.devices[0]['lower']]))
    check_refuses(n, table, match='not a copy the table recorded')


def test_a_recorded_copy_that_changed_refuses(node):
    n = node()
    text = slave_copies(n, [n.devices[0]['upper'], n.devices[0]['lower']])
    other_ns(node, '9', text)
    table = table_of(n)
    (node.proc / '9' / 'mountinfo').write_text(text.replace(' master:500 ', ' master:500 shared:900 ', 1))
    check_refuses(n, table, match='not a copy the table recorded')


def test_recorded_copies_may_go(node):
    n = node()
    other_ns(node, '9', slave_copies(n, [n.devices[0]['upper'], n.devices[0]['lower']]))
    table = table_of(n)
    (node.proc / '9' / 'mountinfo').write_text(slave_copies(n, []).replace(
        '\n2001 ', '\n#').split('\n#')[0] + '\n')  # only the root copy is left
    assert run(n, table)[2].startswith('NEXT: umount -- ')


# --- #130 review r5: the kernel's list of namespaces, not the processes -----------------------------------------

def held(node, pid, kind, ns):
    """A namespace that only a thread (task/<tid>/ns/mnt) or an open descriptor (fd/<n>) of `pid` refers to."""
    if kind == 'task':
        (node.proc / pid / 'task' / '99' / 'ns').mkdir(parents=True)
        (node.proc / pid / 'task' / '99' / 'ns' / 'mnt').symlink_to(ns)
    else:
        (node.proc / pid / 'fd').mkdir(parents=True)
        (node.proc / pid / 'fd' / '5').symlink_to(ns)


@pytest.mark.parametrize('kind', ['task', 'fd'])
def test_a_namespace_only_a_thread_or_descriptor_holds_must_be_in_the_kernel_list(node, kind):
    n = node()
    held(node, '1', kind, 'mnt:[77]')
    refuse(n, match=r'missing from the kernel list \(mnt:\[77\]\)')


@pytest.mark.parametrize('kind', ['task', 'fd'])
def test_such_a_namespace_in_the_kernel_list_is_read(node, kind):
    """The kernel lists it (here: pid 30 stands for the list's entry), so its view is judged like any other."""
    n = node()
    held(node, '1', kind, 'mnt:[77]')
    target = n.devices[1]['target']
    other_ns(node, '30', slave_copies(n, [], extra=['2100 2000 0:77 / %s rw - tmpfs tmpfs rw' % target]), ns='77')
    refuse(n, match='would propagate to mount 2100')


def test_namespaces_subcommand_counts_or_refuses(node, capsys, monkeypatch):
    n = node()
    monkeypatch.setattr(g3, 'snapshot', lambda: (n.mountinfo(), n.losetup(), g3.other_namespaces()))
    other_ns(node, '9', slave_copies(n, []))
    assert g3.main(['namespaces']) == 0
    assert capsys.readouterr().out.strip().endswith(': 1 besides this one')
    held(node, '1', 'fd', 'mnt:[78]')
    assert g3.main(['namespaces']) == 1
    assert 'cannot all be proved' in capsys.readouterr().out


def test_the_real_kernel_list_gives_this_namespace_first_or_refuses():
    """The real NS_MNT_GET_NEXT/PREV walk. Without the right to see all namespaces (the unit container) or on a
    kernel without these requests it refuses; with them it starts with this namespace and never repeats one."""
    names = []
    try:
        for name, fd in g3.list_namespaces():
            assert os.fstat(fd).st_ino == int(name[len('mnt:['):-1])
            names.append(name)
    except g3.Refused as refused:
        assert 'does not list its mount namespaces' in str(refused)
    else:
        assert names[0] == os.readlink('/proc/self/ns/mnt') and len(set(names)) == len(names)


def test_the_request_numbers_are_the_kernels():
    """_IOR(NSIO=0xb7, 11 and 12, struct mnt_ns_info of 16 bytes), as include/uapi/linux/nsfs.h defines them."""
    assert (g3.NS_MNT_GET_NEXT >> 30, (g3.NS_MNT_GET_NEXT >> 16) & 0x3fff, (g3.NS_MNT_GET_NEXT >> 8) & 0xff,
            g3.NS_MNT_GET_NEXT & 0xff) == (2, 16, 0xb7, 11)
    assert g3.NS_MNT_GET_PREV == g3.NS_MNT_GET_NEXT + 1


# --- #130 review r6: a list filtered by rights ends like a whole one --------------------------------------------

def all_three_refuse(node, n, monkeypatch, capsys, change, match):
    """`table`, `check` (on a table approved before) and `namespaces` all refuse after `change`."""
    table = g3.build_table(4, n.mountinfo(), n.losetup())
    change()
    refuse(n, match=match)
    check_refuses(n, table, match)
    monkeypatch.setattr(g3, 'snapshot', lambda: (n.mountinfo(), n.losetup(), g3.other_namespaces()))
    assert g3.main(['namespaces']) == 1
    assert re.search(match, capsys.readouterr().out)


def relink(path, target):
    os.unlink(path)
    path.symlink_to(target)


def selinux(node, tmp_path, monkeypatch, state, context, modules='lockdown,capability,yama,selinux,landlock'):
    """SELinux in the LSM list (unless `modules` says otherwise), its state file (None: absent) and our domain."""
    (tmp_path / 'securityfs' / 'lsm').write_text(modules)
    enforce = tmp_path / 'selinux' / 'enforce'
    enforce.parent.mkdir(exist_ok=True)
    if state is not None:
        enforce.write_text(state)
    monkeypatch.setattr(g3, 'SELINUX_ENFORCE', str(enforce))
    (node.proc / 'self' / 'attr').mkdir(exist_ok=True)
    (node.proc / 'self' / 'attr' / 'current').write_text(context + '\0')


CONFINED = 'system_u:system_r:container_t:s0'
UNCONFINED = 'unconfined_u:unconfined_r:unconfined_t:s0-s0:c0.c1023'
SCOPE_CASES = {
    'user': 'not in the initial user namespace', 'pid': 'not in the initial pid namespace',
    'no-cap': 'CAP_SYS_ADMIN is not effective', 'no-capeff': 'CAP_SYS_ADMIN is not effective',
    'confined': 'SELinux is enforcing',
    # #130 review r7: the SELinux state cannot be read or is not 0/1
    'state-missing': 'enforce cannot be read', 'state-empty': "SELinux state '' is neither",
    'state-other': "SELinux state '2' is neither",
    # #130 review r7: modules that may refuse the capability, or no list at all
    'lsm-missing': 'lsm cannot be read', 'lsm-empty': 'active security modules is empty',
    'lsm-apparmor': 'security modules apparmor are active', 'lsm-bpf': 'security modules bpf are active',
}


@pytest.mark.parametrize('case', sorted(SCOPE_CASES))
def test_a_caller_the_kernel_may_list_only_part_for_refuses(node, monkeypatch, capsys, tmp_path, case):
    """Linux v6.13 leaves out the namespaces the caller lacks CAP_SYS_ADMIN over and still ends with ENOENT, so the
    fake list (which lists everything) is not trusted unless the caller could see all of it."""
    n = node()
    self_dir = node.proc / 'self'

    def change():
        if case in ('user', 'pid'):
            relink(self_dir / 'ns' / case, '%s:[4026532999]' % case)
        elif case == 'no-cap':
            (self_dir / 'status').write_text('CapEff:\t00000000a80425fb\n')  # Docker's default set
        elif case == 'no-capeff':
            (self_dir / 'status').write_text('Name:\tpython\n')
        elif case == 'confined':
            selinux(node, tmp_path, monkeypatch, '1', CONFINED)
        elif case.startswith('state-'):  # review r7's fixture: a confined domain, the state unknown
            selinux(node, tmp_path, monkeypatch, {'state-missing': None, 'state-empty': '',
                                                  'state-other': '2'}[case], CONFINED)
        elif case == 'lsm-missing':
            os.unlink(tmp_path / 'securityfs' / 'lsm')
        else:
            (tmp_path / 'securityfs' / 'lsm').write_text(
                {'lsm-empty': '\n', 'lsm-apparmor': 'lockdown,capability,yama,apparmor',
                 'lsm-bpf': 'lockdown,capability,yama,selinux,bpf,landlock'}[case])
            selinux(node, tmp_path, monkeypatch, '1', UNCONFINED, modules=(tmp_path / 'securityfs' / 'lsm').read_text())
    all_three_refuse(node, n, monkeypatch, capsys, change, SCOPE_CASES[case])


@pytest.mark.parametrize('state, context, modules', [
    ('1', UNCONFINED, 'lockdown,capability,yama,selinux,landlock'),  # enforcing as unconfined_t
    ('0', CONFINED, 'lockdown,capability,yama,selinux,landlock'),  # permissive
    (None, CONFINED, 'lockdown,capability,yama,integrity,ima,evm,ipe,landlock'),  # SELinux not active at all
])
def test_scope_passes(node, tmp_path, monkeypatch, state, context, modules):
    n = node()
    selinux(node, tmp_path, monkeypatch, state, context, modules)
    g3.build_table(4, n.mountinfo(), n.losetup())


def test_a_namespace_held_only_by_an_nsfs_mount_must_be_listed(node, monkeypatch, capsys):
    """Review r6's case: no process, thread or descriptor holds the namespace, only an nsfs bind mount; a list that
    lacks it (as a filtered v6.13 list would) is refused in all three paths."""
    n = node()
    all_three_refuse(node, n, monkeypatch, capsys,
                     lambda: n.add(1995, ROOT_ID, '0:4', 'mnt:[4026532999]', '/run/held', 'nsfs', 'nsfs', None),
                     r'held by nsfs mounts are missing from the kernel list \(mnt:\[4026532999\]\)')


def test_an_nsfs_mount_in_another_namespace_is_checked_too(node):
    n = node()
    other_ns(node, '9', slave_copies(n, [], extra=['2200 2000 0:4 mnt:[88] /held rw - nsfs nsfs rw']))
    refuse(n, match=r'missing from the kernel list \(mnt:\[88\]\)')


def test_nsfs_mounts_of_listed_namespaces_pass(node):
    n = node()
    other_ns(node, '9', slave_copies(n, [], extra=['2200 2000 0:4 mnt:[1] /held rw - nsfs nsfs rw']))
    n.add(1995, ROOT_ID, '0:4', 'mnt:[9]', '/run/held', 'nsfs', 'nsfs', None)
    n.add(1996, ROOT_ID, '0:4', 'net:[5]', '/run/netns/x', 'nsfs', 'nsfs', None)  # not a mount namespace
    g3.build_table(4, n.mountinfo(), n.losetup())


def test_the_real_scope_check_refuses_in_the_unit_container():
    """The unit container has its own PID namespace and no CAP_SYS_ADMIN: the real check must refuse."""
    with pytest.raises(g3.Refused, match='initial|CAP_SYS_ADMIN|SELinux'):
        g3.listing_scope()


def test_the_initial_namespace_numbers_are_the_kernels():
    assert (g3.INIT_USER_NS, g3.INIT_PID_NS) == ('user:[4026531837]', 'pid:[4026531836]')


# --- #134: the loop list command itself -------------------------------------------------------------------------

def test_the_loop_list_uses_raw_output_not_read_only():
    """util-linux's -r is --read-only, refused in list mode (production's 2.37.4 refused G5 step 1); --raw is the
    raw list format."""
    assert '--raw' in g3.LOSETUP and '-r' not in g3.LOSETUP


@pytest.mark.skipif(shutil.which('losetup') is None, reason='no util-linux losetup in this image')
def test_the_real_losetup_accepts_the_loop_list_command():
    done = subprocess.run(g3.LOSETUP, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30, check=False)
    assert done.returncode == 0, done.stderr
    g3.loops(done.stdout.decode())  # whatever this container has attached, it parses
