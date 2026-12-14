"""#134 H1: avc_window.py ties audit denials to the one delete helper container that E1 observed.

Production observation (#134 issuecomment-7672488902): the helper ran 13 ms, exited 1 with an empty log, and the
audit log held no denial for it while dontaudit rules were loaded. fixtures/*-e1.* are that run's records.
"""
import os
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import avc_window as aw  # noqa: E402


def fx(name):
    return os.path.join(HERE, 'fixtures', name)


def run(avc, capsys, **kw):
    args = [kw.get('helper', fx('helper-e1.json')), kw.get('inspect', fx('inspect-e1.json')), fx(avc),
            kw.get('dirctx', fx('dirctx-e1.txt'))]
    rc = aw.main(args)
    return rc, capsys.readouterr().out


def test_e1_record_has_no_helper_denial(capsys):
    """The production record: dontaudit loaded, nothing in the helper's run. rc 2, never a cause."""
    rc, out = run('avc-e1.txt', capsys)
    assert rc == 2
    assert 'helper container_t:s0:c324,c412 volume s0:c84,c560' in out
    assert out.rstrip().endswith('NONE: no denial from the helper context in its run')


def test_mcs_denial_on_the_volume_is_shown(capsys):
    rc, out = run('avc-mcs.txt', capsys)
    assert rc == 0
    assert 'HELPER rm { read } dir tcontext=container_file_t:s0:c84,c560 permissive=0' in out
    assert out.rstrip().endswith('MCS: 1 enforced denial(s) from the helper on the volume level s0:c84,c560')


def test_other_helper_denials_are_listed_but_not_a_cause(capsys):
    """An in-run denial on something else is printed; an MCS record outside the run (12:30) is not counted."""
    rc, out = run('avc-other.txt', capsys)
    assert rc == 1
    assert 'HELPER sh { write } fifo_file tcontext=container_runtime_t:s0 permissive=0' in out
    assert '1797165000' not in out
    assert out.rstrip().endswith('OTHER: 1 denial(s) from the helper, none on the volume level')


def test_inspect_of_another_container_refuses(tmp_path, capsys):
    other = tmp_path / 'inspect.json'
    other.write_text(open(fx('inspect-e1.json')).read().replace('bc93acc7', '00000000'))
    rc, out = run('avc-mcs.txt', capsys, inspect=str(other))
    assert rc == 3 and 'REFUSED' in out


@pytest.mark.parametrize('ctx', ['system_u:object_r:container_file_t:s0', 'garbage', ''])
def test_volume_without_a_two_category_level_refuses(tmp_path, capsys, ctx):
    d = tmp_path / 'dirctx.txt'
    d.write_text(ctx + '\n')
    rc, out = run('avc-mcs.txt', capsys, dirctx=str(d))
    assert rc == 3 and 'REFUSED' in out
