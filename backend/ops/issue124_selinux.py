"""#128: the SELinux level a Pod needs to read an existing volume read-only on an enforcing node (read/emit only).

    python3 -I -B backend/ops/issue124_selinux.py level CONTEXTS_FILE   -> prints one MCS level, e.g. s0:c734,c826

Why: on an SELinux-enforcing node the runtime relabels a volume only for a read-write mount, to the mounting Pod's
own MCS level. A Pod that mounts the volume read-only keeps the label the last read-write Pod (the api) left, and a
different level of its own is denied every read (#124 run r202612110254, step 3.4). So the read-only Pod runs with
the level the volume already carries. Nothing is relabelled or written.

CONTEXTS_FILE is the node's `find <volume directory> -xdev -printf '%Z\\n'` output: one SELinux context per entry,
the directory itself included. The level is printed only when every line is the same context of the form
`<user>_u:object_r:container_file_t:s0:cA,cB` with 0 <= A < B <= 1023. An empty file, a line that is not such a
context (`?` when SELinux is off, another type, one or three categories), or two distinct contexts refuses with
rc 1 and a fixed message: the read is unclear, and the step stops.
Standard library only; no cluster access.
"""
import re
import sys

LEVEL = re.compile(r's0:c(0|[1-9][0-9]{0,3}),c(0|[1-9][0-9]{0,3})')
CONTEXT = re.compile(r'[a-z][a-z0-9_]*_u:object_r:container_file_t:(.+)')


class Refused(Exception):
    pass


def check_level(level):
    """The level itself, or Refused: exactly two categories, ascending, each within c0..c1023."""
    match = LEVEL.fullmatch(level) if isinstance(level, str) else None
    if not match or not int(match.group(1)) < int(match.group(2)) <= 1023:
        raise Refused('not an MCS level of the form s0:cA,cB with A < B <= 1023')
    return level


def volume_level(lines):
    contexts = set(lines)
    if not lines:
        raise Refused('no context was read')
    if len(contexts) != 1:
        raise Refused('the volume carries %d distinct contexts; the level is unclear' % len(contexts))
    match = CONTEXT.fullmatch(contexts.pop())
    if not match:
        raise Refused('the context is not container_file_t with a user and object_r')
    return check_level(match.group(1))


def main(argv):
    try:
        if argv[:1] != ['level'] or len(argv) != 2:
            raise Refused('usage: level CONTEXTS_FILE')
        with open(argv[1], encoding='ascii') as source:
            text = source.read()
        if not text.endswith('\n'):
            raise Refused('the contexts file is empty or does not end with a newline')
        print(volume_level(text[:-1].split('\n')))
    except (Refused, OSError, UnicodeDecodeError) as error:
        print('REFUSED: ' + (str(error) if isinstance(error, Refused) else 'the contexts file cannot be read'),
              file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
