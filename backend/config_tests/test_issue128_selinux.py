"""#128: read-only operator Pods on an SELinux-enforcing node take the image volume's level; G2's finalize tool.

The renderer tests need the repository root (infra/hosting): run them with the repository mounted, as the #128
commit message says. With only backend/ mounted they skip, and the rest runs.
"""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from ops import api_env_patch, issue124_finalize_ns as fin, issue124_selinux as sel

RENDERER = Path(__file__).resolve().parents[2] / 'infra' / 'hosting' / 'render-issue124-pod.sh'
CONTEXT = 'system_u:object_r:container_file_t:s0:c441,c682'
IMAGE = 'docker.io/library/anxious-api@sha256:' + 'a' * 64
LEVELS_OK = ['s0:c441,c682', 's0:c0,c1', 's0:c1022,c1023', 's0:c9,c10']
LEVELS_BAD = ['', 's0', 's0:c441', 's0:c682,c441', 's0:c5,c5', 's0:c1,c1024', 's0:c01,c2', 's0:c1,c2,c3',
              's0-s0:c1,c2', 's1:c1,c2', 's0:c1.c2', 's0:c1,c2 ', '?']


# --- the node read: one context for the whole volume ------------------------------------------------------------

def test_one_context_gives_its_level():
    assert sel.volume_level([CONTEXT] * 3) == 's0:c441,c682'
    assert sel.volume_level(['unconfined_u:object_r:container_file_t:s0:c0,c1023']) == 's0:c0,c1023'


@pytest.mark.parametrize('lines', [
    [],                                                                     # nothing read
    [''],                                                                   # an empty line only
    ['?', '?'],                                                             # SELinux off: find prints ?
    [CONTEXT, 'system_u:object_r:container_file_t:s0:c734,c826'],          # two api Pods' levels: unclear
    [CONTEXT, CONTEXT + ' '],                                               # not one context
    ['system_u:object_r:var_lib_t:s0'],                                     # not relabelled by a container runtime
    ['system_u:object_r:container_file_t:s0'],                              # no categories (shared label)
    ['system_u:object_r:container_file_t:s0:c441'],                         # one category
    ['system_u:object_r:container_file_t:s0:c682,c441'],                   # not ascending
    ['system_u:system_r:container_file_t:s0:c441,c682'],                   # a process role, not object_r
    ['object_r:container_file_t:s0:c441,c682'],                            # no user
])
def test_unclear_reads_refuse(lines):
    with pytest.raises(sel.Refused):
        sel.volume_level(lines)


def test_cli_prints_the_level_or_refuses(tmp_path, capsys):
    contexts = tmp_path / 'contexts.txt'
    contexts.write_text(CONTEXT + '\n' + CONTEXT + '\n')
    assert sel.main(['level', str(contexts)]) == 0
    assert capsys.readouterr().out == 's0:c441,c682\n'
    for text in ('', '\n', CONTEXT, CONTEXT + '\n\n', CONTEXT + '\nsystem_u:object_r:container_file_t:s0:c1,c2\n'):
        contexts.write_text(text)
        assert sel.main(['level', str(contexts)]) == 1
    assert sel.main(['level', str(tmp_path / 'missing.txt')]) == 1
    assert sel.main(['level']) == 1 and sel.main(['other', str(contexts)]) == 1
    err = capsys.readouterr().err
    assert err.count('REFUSED: ') == 8 and 'c1,c2' not in err  # fixed messages, no context echoed


@pytest.mark.parametrize('level', LEVELS_OK + LEVELS_BAD)
def test_node_read_and_verify_pod_accept_the_same_levels(level):
    """api_env_patch.py runs standalone (python -I), so it keeps its own copy of the rule: the two must agree."""
    outcomes = []
    for check in (sel.check_level, api_env_patch.selinux_level):
        try:
            outcomes.append(check(level) == level)
        except (sel.Refused, api_env_patch.Refused):
            outcomes.append(False)
    assert outcomes == [level in LEVELS_OK] * 2


# --- render-issue124-pod.sh ---------------------------------------------------------------------------------------

def render(mode, **env):
    if not RENDERER.is_file():
        pytest.skip('infra/hosting is not mounted (run with the repository root mounted)')
    return subprocess.run(['bash', str(RENDERER), mode], env={'PATH': os.environ['PATH'], 'API_IMAGE': IMAGE, **env},
                          capture_output=True, text=True, check=False)


def test_live_pod_runs_with_the_volume_level_and_stays_read_only():
    done = render('live', SELINUX_LEVEL='s0:c441,c682')
    assert done.returncode == 0, done.stderr
    lines = done.stdout.splitlines()
    at = lines.index('    seccompProfile: {type: RuntimeDefault}')
    # Pod-level securityContext, the line right after seccompProfile and before containers
    assert lines[at + 1:at + 3] == ['    seLinuxOptions: {level: "s0:c441,c682"}', '  containers:']
    assert lines[lines.index('  securityContext:') + 1:at] == [
        '    runAsNonRoot: true', '    runAsUser: 10001', '    runAsGroup: 10001', '    fsGroup: 10001',
        '    fsGroupChangePolicy: OnRootMismatch']
    assert done.stdout.count('seLinuxOptions') == 1 and 'type:' not in lines[at + 1]  # level only: no type/user/role
    assert '        - {name: images, mountPath: /var/lib/posts/images, readOnly: true}' in lines
    assert '      persistentVolumeClaim: {claimName: hosting-post-images, readOnly: true}' in lines


@pytest.mark.parametrize('level', [None] + LEVELS_BAD)
def test_live_refuses_without_a_valid_level(level):
    done = render('live', **({} if level is None else {'SELINUX_LEVEL': level}))
    assert done.returncode != 0 and done.stdout == ''


def test_candidate_takes_no_level():
    """The candidate's new volume is mounted read-write and relabelled to the Pod's own level."""
    done = render('candidate', CANDIDATE_PVC='hosting-post-images-restore-r1', SELINUX_LEVEL='s0:c1,c2')
    assert done.returncode != 0 and done.stdout == ''
    done = render('candidate', CANDIDATE_PVC='hosting-post-images-restore-r1', SELINUX_LEVEL='')
    assert done.returncode != 0 and done.stdout == ''


# --- issue124_finalize_ns.py (G2: #61 option 1 with the gate packet's namespace and UID) ----------------------

NS_UID = '3f0c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a10'
DISCOVERY_MESSAGE = ('Discovery failed for some groups, 1 failing: unable to retrieve the complete list of server '
                     'APIs: metrics.k8s.io/v1beta1: stale GroupVersion discovery: metrics.k8s.io/v1beta1')


def terminating(name='codex-trial', uid=NS_UID):
    return {'apiVersion': 'v1', 'kind': 'Namespace',
            'metadata': {'name': name, 'uid': uid, 'resourceVersion': '9123', 'deletionTimestamp': '2026-12-12T01:00:00Z'},
            'spec': {'finalizers': ['kubernetes']},
            'status': {'phase': 'Terminating', 'conditions': [
                {'type': 'NamespaceContentRemaining', 'status': 'False'},
                {'type': 'NamespaceDeletionContentFailure', 'status': 'False'},
                {'type': 'NamespaceFinalizersRemaining', 'status': 'False'},
                {'type': 'NamespaceDeletionDiscoveryFailure', 'status': 'True', 'message': DISCOVERY_MESSAGE}]}}


def service(name, status='True', reason='Passed'):
    return {'metadata': {'name': name}, 'status': {'conditions': [{'type': 'Available', 'status': status, 'reason': reason}]}}


class FakeCluster:
    def __init__(self, namespace, lists=None, failing=('metrics.k8s.io/v1beta1',), services=None):
        self.namespace, self.lists, self.failing = namespace, lists or {}, set(failing)
        self.services = services if services is not None else [
            service('v1.apps'), service('v1beta1.metrics.k8s.io', 'False', 'MissingEndpoints')]
        self.calls, self.replaced = [], []

    def __call__(self, args, **_):
        self.calls.append(args[1:])
        assert args[0] == '/usr/local/bin/k3s' and args[1] == 'kubectl'
        if args[2:4] == ['get', 'namespace']:
            body = json.dumps(self.namespace) if self.namespace else ''
            return SimpleNamespace(returncode=0, stdout=body.encode())
        if args[2:4] == ['replace', '--raw']:
            assert args[5] == '-f'
            with open(args[6]) as stream:
                self.replaced.append((args[4], json.load(stream)))
            self.namespace = None  # finalized: gone
            return SimpleNamespace(returncode=0, stdout=b'{}')
        assert args[2:4] == ['get', '--raw']
        path = args[4]
        documents = {
            '/api/v1': {'resources': [{'name': 'pods', 'namespaced': True, 'verbs': ['get', 'list']},
                                      {'name': 'pods/log', 'namespaced': True, 'verbs': ['get']},
                                      {'name': 'namespaces', 'namespaced': False, 'verbs': ['list']}]},
            '/apis': {'groups': [{'versions': [{'groupVersion': 'apps/v1'}]},
                                 {'versions': [{'groupVersion': 'metrics.k8s.io/v1beta1'}]},
                                 {'versions': [{'groupVersion': 'cilium.io/v2'}]}]},
            '/apis/apps/v1': {'resources': [{'name': 'deployments', 'namespaced': True, 'verbs': ['list']}]},
            '/apis/metrics.k8s.io/v1beta1': {'resources': []},
            '/apis/cilium.io/v2': {'resources': [{'name': 'ciliumnetworkpolicies', 'namespaced': True, 'verbs': ['list']}]},
            '/apis/apiregistration.k8s.io/v1/apiservices': {'items': self.services, 'metadata': {}},
        }
        if path.startswith('/apis/') and path[len('/apis/'):] in self.failing:  # discovery of a failing group
            return SimpleNamespace(returncode=1, stdout=b'')
        if path in documents:
            return SimpleNamespace(returncode=0, stdout=json.dumps(documents[path]).encode())
        match = re.fullmatch(r'(/api/v1|/apis/[^/]+/[^/]+)/namespaces/([^/]+)/([a-z]+)\?limit=500', path)
        assert match, path
        items = self.lists.get(match.group(3), [])
        return SimpleNamespace(returncode=0, stdout=json.dumps({'items': items, 'metadata': {}}).encode())


@pytest.fixture
def cluster(monkeypatch, tmp_path):
    real = tempfile.NamedTemporaryFile
    monkeypatch.setattr(fin.tempfile, 'NamedTemporaryFile', lambda *a, **k: real(*a, **{**k, 'dir': str(tmp_path)}))
    monkeypatch.setattr(fin.os, 'geteuid', lambda: 0)
    monkeypatch.setattr(fin, 'WAIT', 1)

    def make(*args, **kwargs):
        fake = FakeCluster(*args, **kwargs)
        monkeypatch.setattr(fin.subprocess, 'run', fake)
        return fake
    return make


def test_finalizes_the_named_namespace_pinned_to_its_uid(cluster, capsys):
    fake = cluster(terminating())
    assert fin.main(['codex-trial', NS_UID]) == 0
    assert len(fake.replaced) == 1
    path, body = fake.replaced[0]
    assert path == '/api/v1/namespaces/codex-trial/finalize'
    assert body['metadata']['uid'] == NS_UID and body['metadata']['resourceVersion'] == '9123'
    assert body['spec']['finalizers'] == []
    listed = [call[3] for call in fake.calls if call[1:3] == ['get', '--raw'] and '/namespaces/' in call[3]]
    assert sorted(listed) == ['/api/v1/namespaces/codex-trial/pods?limit=500',
                              '/apis/apps/v1/namespaces/codex-trial/deployments?limit=500',
                              '/apis/cilium.io/v2/namespaces/codex-trial/ciliumnetworkpolicies?limit=500']
    assert capsys.readouterr().out.endswith('namespace codex-trial is gone\nresult rc=0\n')


@pytest.mark.parametrize('argv', [[], ['codex-trial'], ['m2-hosting', NS_UID], ['kube-system', NS_UID],
                                  ['codex-trial', NS_UID.upper()], ['codex-trial', NS_UID[:-1]],
                                  ['codex-trial', NS_UID, 'extra'], ['codex-trial ', NS_UID]])
def test_arguments_refuse_before_any_read(cluster, argv):
    fake = cluster(terminating())
    assert fin.main(argv) == 3
    assert fake.calls == []


def test_another_uid_refuses_and_changes_nothing(cluster):
    fake = cluster(terminating(uid='54a486c3-0750-411b-82bb-70a39b3c80b4'))
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


def test_content_left_refuses_and_changes_nothing(cluster):
    fake = cluster(terminating(), lists={'deployments': [{'metadata': {'name': 'access-web-runner-v1'}}]})
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


def test_another_failing_api_group_refuses_and_changes_nothing(cluster):
    fake = cluster(terminating(), failing=('metrics.k8s.io/v1beta1', 'cilium.io/v2'))
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


def test_a_discovery_condition_naming_another_group_refuses(cluster):
    namespace = terminating()
    namespace['status']['conditions'][3]['message'] = DISCOVERY_MESSAGE.replace('1 failing', '2 failing')
    fake = cluster(namespace)
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


@pytest.mark.parametrize('version', [None, '', 9123])
def test_a_namespace_without_a_resource_version_refuses_before_the_put(cluster, version):
    """#128 review major: without a resourceVersion the finalize PUT would not be conditional."""
    namespace = terminating()
    if version is None:
        del namespace['metadata']['resourceVersion']
    else:
        namespace['metadata']['resourceVersion'] = version
    fake = cluster(namespace)
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


def test_an_object_of_another_name_refuses(cluster):
    fake = cluster(terminating(name='codex-runner'))
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


@pytest.mark.parametrize('services', [
    [service('v1.apps'), service('v1beta1.metrics.k8s.io', 'False', 'MissingEndpoints'),
     service('v2.cilium.io', 'False', 'MissingEndpoints')],                       # another APIService down
    [service('v1beta1.metrics.k8s.io', 'False', 'FailedDiscoveryCheck')],          # metrics, another reason
    [service('v1beta1.metrics.k8s.io', 'Unknown', 'MissingEndpoints')],
    [{'metadata': {'name': 'v1.apps'}, 'status': {'conditions': []}}],             # no Available condition
    [],                                                                             # an empty list is not proof
])
def test_apiservices_other_than_the_approved_g2_state_refuse(cluster, services):
    """#128 review major: G2 approved metrics.k8s.io Available=False (MissingEndpoints) only; read just before."""
    fake = cluster(terminating(), services=services)
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert fake.replaced == []


def test_metrics_available_again_is_fine(cluster):
    fake = cluster(terminating(), services=[service('v1.apps'), service('v1beta1.metrics.k8s.io')])
    assert fin.main(['codex-trial', NS_UID]) == 0 and len(fake.replaced) == 1


def test_apiservices_are_read_again_right_before_the_put(cluster):
    """#128 review r2: the APIService state is checked after the enumeration too; a change in between refuses."""
    fake = cluster(terminating())
    original = fake.__call__
    reads = []

    def changing(args, **kwargs):
        if args[2:5] == ['get', '--raw', '/apis/apiregistration.k8s.io/v1/apiservices']:
            reads.append(len(fake.calls))
            if len(reads) == 2:  # the second read sees another APIService down
                fake.services = fake.services + [service('v2.cilium.io', 'False', 'FailedDiscoveryCheck')]
        return original(args, **kwargs)
    fin.subprocess.run = changing
    assert fin.main(['codex-trial', NS_UID]) == 3
    assert len(reads) == 2 and fake.replaced == []
    listed = [i for i, call in enumerate(fake.calls) if call[1:3] == ['get', '--raw'] and '/namespaces/' in call[3]]
    assert reads[0] < min(listed) and reads[1] > max(listed)  # before and after the enumeration
