"""#134 H1: finalize_check_ns.py finalizes only an emptied #134 check namespace.

Production observation (#134 issuecomment-7683257166): `issue134-check-r202612131021` stayed Terminating with no
content, because v1beta1.metrics.k8s.io is Available=False (MissingEndpoints); issue124_finalize_ns.py accepts only
the #124 runner namespaces (rc 3). The FakeCluster follows backend/config_tests/test_issue128_selinux.py.
"""
import json
import os
import re
import sys
import tempfile
from types import SimpleNamespace

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import finalize_check_ns as fin  # noqa: E402

NS = 'issue134-check-r202612131021'
NS_UID = '3f0c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a10'
DISCOVERY_MESSAGE = ('Discovery failed for some groups, 1 failing: unable to retrieve the complete list of server '
                     'APIs: metrics.k8s.io/v1beta1: stale GroupVersion discovery: metrics.k8s.io/v1beta1')
PROBE = '/api/v1/namespaces/issue134-finalize-probe-absent'


def terminating(name=NS, uid=NS_UID, labels=None):
    return {'apiVersion': 'v1', 'kind': 'Namespace',
            'metadata': {'name': name, 'uid': uid, 'resourceVersion': '9123', 'deletionTimestamp': '2026-12-13T13:20:00Z',
                         'labels': {'app.kubernetes.io/part-of': 'issue134-check'} if labels is None else labels},
            'spec': {'finalizers': ['kubernetes']},
            'status': {'phase': 'Terminating', 'conditions': [
                {'type': 'NamespaceContentRemaining', 'status': 'False'},
                {'type': 'NamespaceDeletionContentFailure', 'status': 'False'},
                {'type': 'NamespaceFinalizersRemaining', 'status': 'False'},
                {'type': 'NamespaceDeletionDiscoveryFailure', 'status': 'True', 'message': DISCOVERY_MESSAGE}]}}


def service(name, status='True', reason='Passed'):
    return {'metadata': {'name': name}, 'status': {'conditions': [{'type': 'Available', 'status': status, 'reason': reason}]}}


def klog(verb, path, status):
    return ('I1214 05:06:40.123456   12345 round_trippers.go:632] "Response" verb="%s" url="https://127.0.0.1:6443%s" '
            'status="%s" milliseconds=4' % (verb, path, status))


PROBE_ANSWER = '\n'.join([klog('GET', PROBE, '404 Not Found'),
                          'Error from server (NotFound): namespaces "issue134-finalize-probe-absent" not found']).encode()


def refusal(status, reason):
    return '\n'.join([klog('PUT', '/api/v1/namespaces/%s/finalize' % NS, status),
                      'Error from server (%s): Operation cannot be fulfilled on namespaces "%s": the object has been '
                      'modified; please apply your changes to the latest version and try again' % (reason, NS)]).encode()


class FakeCluster:
    def __init__(self, namespace, lists=None, failing=('metrics.k8s.io/v1beta1',), services=None, answers=()):
        self.namespace, self.lists, self.failing = namespace, lists or {}, set(failing)
        self.services = services if services is not None else [
            service('v1.apps'), service('v1beta1.metrics.k8s.io', 'False', 'MissingEndpoints')]
        self.calls, self.replaced, self.answers = [], [], list(answers)

    def __call__(self, args, **_):
        self.calls.append(args[1:])
        assert args[0] == '/usr/local/bin/k3s' and args[1] == 'kubectl'
        if args[2:4] == ['get', 'namespace']:
            body = json.dumps(self.namespace) if self.namespace else ''
            return SimpleNamespace(returncode=0, stdout=body.encode(), stderr=b'')
        if args[2:4] == ['replace', '--raw']:
            assert args[5] == '-f' and args[7:] == ['-v=6']
            with open(args[6]) as stream:
                self.replaced.append((args[4], json.load(stream)))
            if self.answers:
                return SimpleNamespace(returncode=1, stdout=b'', stderr=self.answers.pop(0))
            self.namespace = None
            return SimpleNamespace(returncode=0, stdout=b'{}', stderr=b'')
        assert args[2:4] == ['get', '--raw']
        path = args[4]
        if path == PROBE:
            assert args[5:] == ['-v=6']
            return SimpleNamespace(returncode=1, stdout=b'', stderr=PROBE_ANSWER)
        documents = {
            '/api/v1': {'resources': [{'name': 'pods', 'namespaced': True, 'verbs': ['get', 'list']},
                                      {'name': 'persistentvolumeclaims', 'namespaced': True, 'verbs': ['list']},
                                      {'name': 'pods/log', 'namespaced': True, 'verbs': ['get']},
                                      {'name': 'namespaces', 'namespaced': False, 'verbs': ['list']}]},
            '/apis': {'groups': [{'versions': [{'groupVersion': 'apps/v1'}]},
                                 {'versions': [{'groupVersion': 'metrics.k8s.io/v1beta1'}]}]},
            '/apis/apps/v1': {'resources': [{'name': 'deployments', 'namespaced': True, 'verbs': ['list']}]},
            '/apis/apiregistration.k8s.io/v1/apiservices': {'items': self.services, 'metadata': {}},
        }
        if path.startswith('/apis/') and path[len('/apis/'):] in self.failing:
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
    monkeypatch.setattr(fin.time, 'sleep', lambda seconds: None)

    def make(*args, **kwargs):
        fake = FakeCluster(*args, **kwargs)
        monkeypatch.setattr(fin.subprocess, 'run', fake)
        return fake
    return make


def test_finalizes_the_check_namespace_pinned_to_its_uid(cluster, capsys):
    fake = cluster(terminating())
    assert fin.main([NS, NS_UID]) == 0
    assert len(fake.replaced) == 1
    path, body = fake.replaced[0]
    assert path == '/api/v1/namespaces/%s/finalize' % NS
    assert body['metadata']['uid'] == NS_UID and body['metadata']['resourceVersion'] == '9123'
    assert body['spec']['finalizers'] == []
    listed = sorted(call[3] for call in fake.calls if call[1:3] == ['get', '--raw'] and '?limit=' in call[3])
    assert listed == ['/api/v1/namespaces/%s/persistentvolumeclaims?limit=500' % NS,
                      '/api/v1/namespaces/%s/pods?limit=500' % NS,
                      '/apis/apps/v1/namespaces/%s/deployments?limit=500' % NS]
    assert capsys.readouterr().out.endswith('namespace %s is gone\nresult rc=0\n' % NS)


@pytest.mark.parametrize('argv', [[], [NS], ['codex-trial', NS_UID], ['m2-hosting', NS_UID], ['kube-system', NS_UID],
                                  ['android-agent-browser', NS_UID], ['issue134-check-r2026121310', NS_UID],
                                  ['issue134-check-r202612131021x', NS_UID], [NS, NS_UID.upper()], [NS, 'x']])
def test_arguments_refuse_before_any_read(cluster, argv):
    fake = cluster(terminating())
    assert fin.main(argv) == 3
    assert fake.calls == []


@pytest.mark.parametrize('labels', [{}, {'app.kubernetes.io/part-of': 'other'}])
def test_a_namespace_without_the_check_label_refuses(cluster, labels):
    fake = cluster(terminating(labels=labels))
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


def test_another_uid_refuses(cluster):
    fake = cluster(terminating(uid='54a486c3-0750-411b-82bb-70a39b3c80b4'))
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


@pytest.mark.parametrize('kind', ['persistentvolumeclaims', 'pods', 'deployments'])
def test_content_left_refuses(cluster, kind):
    fake = cluster(terminating(), lists={kind: [{'metadata': {'name': 'probe-a'}}]})
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


def test_another_failing_group_refuses(cluster):
    fake = cluster(terminating(), failing=('metrics.k8s.io/v1beta1', 'apps/v1'))
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


@pytest.mark.parametrize('services', [
    [service('v1beta1.metrics.k8s.io', 'False', 'FailedDiscoveryCheck')],
    [service('v1beta1.metrics.k8s.io', 'False', 'MissingEndpoints'), service('v1.apps', 'False', 'X')]])
def test_another_apiservice_state_refuses(cluster, services):
    fake = cluster(terminating(), services=services)
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


def test_a_namespace_not_terminating_refuses(cluster):
    namespace = terminating()
    namespace['status']['phase'] = 'Active'
    fake = cluster(namespace)
    assert fin.main([NS, NS_UID]) == 3
    assert fake.replaced == []


def test_conflicts_retry_then_stop_with_rc_4(cluster, capsys):
    fake = cluster(terminating(), answers=[refusal('409 Conflict', 'Conflict')] * 3)
    assert fin.main([NS, NS_UID]) == 4
    assert len(fake.replaced) == 3
    assert 'modified' not in capsys.readouterr().out


def test_another_refusal_is_rc_5(cluster, capsys):
    cluster(terminating(), answers=[refusal('403 Forbidden', 'Forbidden')])
    assert fin.main([NS, NS_UID]) == 5
    assert 'modified' not in capsys.readouterr().out
