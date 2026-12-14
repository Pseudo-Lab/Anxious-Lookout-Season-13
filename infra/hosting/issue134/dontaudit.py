"""#134 H1: a bounded window without SELinux dontaudit rules, and the proof that the policy is back.

    python3 -I -B dontaudit.py state STATE      record the loaded policy's Dontaudit count (must be > 0)
    python3 -I -B dontaudit.py disable STATE    semodule -DB; the loaded count must then be 0
    python3 -I -B dontaudit.py restore STATE    semodule -B; the loaded count must equal STATE again

Why: in E1 the delete helper exited 1 with an empty log and no AVC (#134 issuecomment-7672488902). A denial that a
dontaudit rule silences is invisible to `ausearch`. `semodule -DB` rebuilds and loads the policy without dontaudit
rules; nothing is allowed that was not before, it only makes silenced denials audited. `semodule -B` rebuilds the
normal policy. Run as root. The caller restores in every case (trap), even when disable fails.

rc 0 done and proved; 1 failed or not proved (output says which); 2 usage.
"""
import os
import re
import subprocess
import sys

SEINFO = '/usr/bin/seinfo'
SEMODULE = '/usr/sbin/semodule'
GETENFORCE = '/usr/sbin/getenforce'
COUNT = re.compile(r'^\s*Auditallow:\s+[0-9]+\s+Dontaudit:\s+([0-9]+)\s*$', re.M)


class Failed(Exception):
    pass


def run(args, timeout=600):
    try:
        done = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    except Exception:
        raise Failed('%s did not run' % os.path.basename(args[0])) from None
    return done.returncode, done.stdout.decode('utf-8', 'replace')


def loaded():
    rc, out = run([SEINFO])
    found = COUNT.findall(out)
    if rc != 0 or len(found) != 1:
        raise Failed('seinfo did not give one Dontaudit count')
    return int(found[0])


def recorded(path):
    text = open(path).read()
    if not re.fullmatch(r'[1-9][0-9]*\n', text):
        raise Failed('state file does not hold a positive count')
    return int(text)


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) != 2 or argv[0] not in ('state', 'disable', 'restore'):
        print('usage: state|disable|restore STATE')
        return 2
    command, path = argv
    try:
        if os.geteuid() != 0:
            raise Failed('not root')
        if command == 'state':
            count = loaded()
            if count <= 0:
                raise Failed('the loaded policy has no dontaudit rules; a restore could not be proved')
            with open(path, 'x') as stream:
                stream.write('%d\n' % count)
            print('STATE: Dontaudit %d' % count)
        elif command == 'disable':
            want = recorded(path)
            rc, out = run([GETENFORCE], timeout=30)
            if rc != 0 or out.strip() != 'Enforcing':
                raise Failed('the node is not Enforcing')
            if loaded() != want:
                raise Failed('the loaded count differs from STATE before the window')
            rc, _ = run([SEMODULE, '-DB'])
            now = loaded()
            if rc != 0 or now != 0:
                print('NOT DISABLED: semodule rc=%d, Dontaudit %d' % (rc, now))
                return 1
            print('DISABLED: Dontaudit 0 (recorded %d)' % want)
        else:
            want = recorded(path)
            rc, _ = run([SEMODULE, '-B'])
            now = loaded()
            if rc != 0 or now != want:
                print('NOT RESTORED: semodule rc=%d, Dontaudit %d, recorded %d' % (rc, now, want))
                return 1
            print('RESTORED: Dontaudit %d' % now)
    except (Failed, OSError, ValueError) as error:
        print('FAILED: %s' % (error if isinstance(error, Failed) else type(error).__name__))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
