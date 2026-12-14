"""#134 H1: the audit denials of one local-path delete helper container, in its own run.

    python3 -I -B avc_window.py HELPER.json INSPECT.json AVC.txt DIRCTX.txt

HELPER.json is `kubectl get pod helper-pod-delete-<pv> -o json`, INSPECT.json `crictl inspect` of its one
container, AVC.txt `ausearch -m AVC ... --input-logs`, DIRCTX.txt `stat -c %C` of the volume directory, as in E1 of
infra/k3s/LOCAL-PATH-SELINUX.md. It reads files only.

Unlike `issue134_localpath.py cause`, it does not need the helper's log: in E1 the helper exited 1 in 13 ms with an
empty log and no recorded denial (#134 issuecomment-7672488902). It is meant for a run with dontaudit rules removed
(dontaudit.py), and lists every denial whose source context is exactly the helper container's label, within its run
(+-2 s). Records without `permissive=` are not counted.

rc 0 `MCS:` at least one enforced denial from the helper on a container_file_t object at the volume's level;
rc 1 `OTHER:` denials from the helper, none on the volume level (each listed);
rc 2 `NONE:` no denial from the helper context in its run;
rc 3 `REFUSED:` the inputs do not describe one helper container and one volume.
"""
import calendar
import json
import re
import sys
import time

SLACK = 2.0
CONTEXT = re.compile(r'([a-z][a-z0-9_]*_u):([a-z][a-z0-9_]*_r):([a-z][a-z0-9_]*_t):(s0(?::c[0-9]+(?:[.,]c[0-9]+)*)?)')
TWO = re.compile(r's0:c(0|[1-9][0-9]{0,3}),c(0|[1-9][0-9]{0,3})')
AVC = re.compile(r'^type=AVC msg=audit\(([0-9]+(?:\.[0-9]+)?):[0-9]+\): avc:\s+denied\s+\{\s*([^}]*?)\s*\}\s+for\s.*?'
                 r'\bcomm="([^"]*)".*?\bscontext=(\S+)\s+tcontext=(\S+)\s+tclass=(\S+)(?:\s+permissive=([01]))?')


class Refused(Exception):
    pass


def instant(text):
    """Seconds since the epoch of an RFC 3339 UTC time with up to 9 fraction digits."""
    match = re.fullmatch(r'([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?Z', text or '')
    if not match:
        raise Refused('time %r is not RFC 3339 UTC' % text)
    whole = calendar.timegm(time.strptime(match.group(1), '%Y-%m-%dT%H:%M:%S'))
    return whole + (float('0.' + match.group(2)) if match.group(2) else 0.0)


def context(text):
    match = CONTEXT.fullmatch(text.strip())
    if not match:
        raise Refused('not an SELinux context: %r' % text.strip()[:80])
    return match.group(3), match.group(4)


def load(helper_path, inspect_path, dirctx_path):
    helper = json.load(open(helper_path))
    inspect = json.load(open(inspect_path))
    statuses = (helper.get('status') or {}).get('containerStatuses') or []
    if len(statuses) != 1:
        raise Refused('the helper Pod has not exactly one container status')
    cid = (statuses[0].get('containerID') or '').replace('containerd://', '')
    info = inspect.get('info') or {}
    spec = info.get('runtimeSpec') or {}
    if not cid or (inspect.get('status') or {}).get('id') != cid:
        raise Refused('inspect is not the helper\'s container')
    if (spec.get('annotations') or {}).get('io.kubernetes.cri.sandbox-uid') != (helper.get('metadata') or {}).get('uid'):
        raise Refused('inspect is not of the helper Pod')
    label = (spec.get('process') or {}).get('selinuxLabel') or ''
    htype, hlevel = context(label)
    if htype != 'container_t' or not TWO.fullmatch(hlevel):
        raise Refused('the helper label is not container_t with two categories')
    start = instant((inspect.get('status') or {}).get('startedAt'))
    finish = instant((inspect.get('status') or {}).get('finishedAt'))
    if finish < start:
        raise Refused('the helper finished before it started')
    vtype, vlevel = context(open(dirctx_path).read())
    if vtype != 'container_file_t' or not TWO.fullmatch(vlevel):
        raise Refused('the volume is not container_file_t with two categories')
    return label, hlevel, vlevel, start, finish


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 4:
        print('usage: HELPER.json INSPECT.json AVC.txt DIRCTX.txt')
        return 3
    try:
        label, hlevel, vlevel, start, finish = load(argv[0], argv[1], argv[3])
        text = open(argv[2]).read()
    except (Refused, OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print('REFUSED: %s' % (error if isinstance(error, Refused) else 'unreadable input (%s)' % type(error).__name__))
        return 3
    print('helper container_t:%s volume %s run %.3f..%.3f (+-%ds)' % (hlevel, vlevel, start, finish, SLACK))
    mine, others, volume = [], 0, 0
    for line in text.splitlines():
        match = AVC.match(line)
        if not match or match.group(7) is None:
            continue
        when = float(match.group(1))
        if not start - SLACK <= when <= finish + SLACK:
            continue
        if match.group(4) != label:
            others += 1
            continue
        try:
            ttype, tlevel = context(match.group(5))
        except Refused:
            ttype, tlevel = '?', '?'
        mine.append('HELPER %s { %s } %s tcontext=%s:%s permissive=%s'
                    % (match.group(3), match.group(2), match.group(6), ttype, tlevel, match.group(7)))
        if match.group(7) == '0' and ttype == 'container_file_t' and tlevel == vlevel:
            volume += 1
    for entry in mine:
        print(entry)
    print('other contexts denied in the window: %d' % others)
    if volume:
        print('MCS: %d enforced denial(s) from the helper on the volume level %s' % (volume, vlevel))
        return 0
    if mine:
        print('OTHER: %d denial(s) from the helper, none on the volume level' % len(mine))
        return 1
    print('NONE: no denial from the helper context in its run')
    return 2


if __name__ == '__main__':
    sys.exit(main())
