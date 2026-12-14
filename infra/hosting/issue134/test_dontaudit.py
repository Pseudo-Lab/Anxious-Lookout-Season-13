"""#134 H1: dontaudit.py opens a bounded window without dontaudit rules and proves the policy is back afterwards."""
import os
import sys
from types import SimpleNamespace

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import dontaudit as da  # noqa: E402

ON = open(os.path.join(HERE, 'fixtures', 'seinfo-on.txt')).read()
OFF = open(os.path.join(HERE, 'fixtures', 'seinfo-off.txt')).read()


class FakeNode:
    def __init__(self, loaded=ON, semodule_rc=0, after_build=None, after_disable=None, enforce='Enforcing'):
        self.loaded, self.semodule_rc, self.calls = loaded, semodule_rc, []
        self.after_build = ON if after_build is None else after_build
        self.after_disable = OFF if after_disable is None else after_disable
        self.enforce = enforce

    def __call__(self, args, **_):
        self.calls.append(args)
        if args == [da.GETENFORCE]:
            return SimpleNamespace(returncode=0, stdout=(self.enforce + '\n').encode())
        if args == [da.SEINFO]:
            return SimpleNamespace(returncode=0, stdout=self.loaded.encode())
        if args[0] == da.SEMODULE:
            if self.semodule_rc == 0:
                self.loaded = self.after_disable if args[1:] == ['-DB'] else self.after_build
            return SimpleNamespace(returncode=self.semodule_rc, stdout=b'')
        raise AssertionError(args)


@pytest.fixture
def node(monkeypatch):
    monkeypatch.setattr(da.os, 'geteuid', lambda: 0)

    def make(**kw):
        fake = FakeNode(**kw)
        monkeypatch.setattr(da.subprocess, 'run', fake)
        return fake
    return make


def test_state_records_the_count(node, tmp_path, capsys):
    node()
    assert da.main(['state', str(tmp_path / 's')]) == 0
    assert (tmp_path / 's').read_text() == '8756\n'
    assert 'Dontaudit 8756' in capsys.readouterr().out


def test_disable_then_restore(node, tmp_path, capsys):
    fake = node()
    s = str(tmp_path / 's')
    assert da.main(['state', s]) == 0
    assert da.main(['disable', s]) == 0
    assert [c for c in fake.calls if c[0] == da.SEMODULE] == [[da.SEMODULE, '-DB']]
    assert da.main(['restore', s]) == 0
    assert [c for c in fake.calls if c[0] == da.SEMODULE][-1] == [da.SEMODULE, '-B']
    out = capsys.readouterr().out
    assert 'DISABLED: Dontaudit 0' in out and 'RESTORED: Dontaudit 8756' in out


def test_disable_refuses_on_a_policy_already_without_dontaudit(node, tmp_path):
    node(loaded=OFF)
    s = str(tmp_path / 's')
    assert da.main(['state', s]) == 1  # a recorded 0 could never prove a restore
    assert not os.path.exists(s)


def test_disable_refuses_when_not_enforcing(node, tmp_path):
    fake = node(enforce='Permissive')
    s = tmp_path / 's'
    s.write_text('8756\n')
    assert da.main(['disable', str(s)]) == 1
    assert not [c for c in fake.calls if c[0] == da.SEMODULE]


def test_disable_reports_a_window_that_did_not_open(node, tmp_path, capsys):
    node(after_disable=ON)
    s = tmp_path / 's'
    s.write_text('8756\n')
    assert da.main(['disable', str(s)]) == 1
    assert 'NOT DISABLED' in capsys.readouterr().out


def test_restore_that_does_not_reach_the_recorded_count_fails(node, tmp_path, capsys):
    node(loaded=OFF, after_build=OFF)
    s = tmp_path / 's'
    s.write_text('8756\n')
    assert da.main(['restore', str(s)]) == 1
    assert 'NOT RESTORED' in capsys.readouterr().out


def test_restore_with_a_failing_semodule_fails(node, tmp_path):
    node(loaded=OFF, semodule_rc=1)
    s = tmp_path / 's'
    s.write_text('8756\n')
    assert da.main(['restore', str(s)]) == 1


@pytest.mark.parametrize('argv', [[], ['state'], ['other', 'x'], ['disable']])
def test_usage(node, argv):
    fake = node()
    assert da.main(argv) == 2
    assert fake.calls == []
