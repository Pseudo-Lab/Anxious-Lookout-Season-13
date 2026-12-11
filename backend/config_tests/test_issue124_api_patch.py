"""#124 B5: the api Deployment patch removes only the chatbot runner parts and refuses anything unreviewed."""
import copy
import json

import pytest

from ops.api_env_patch import Refused, main, render, restore, transform, verify

UID = '0f6c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a10'
ALLOW = '6f0e9a3c-1111-4222-8333-944455556666'  # an env value that must never reach the summary
IMAGE = 'docker.io/library/anxious-api@sha256:' + 'a' * 64
NEW_IMAGE = 'docker.io/library/anxious-api@sha256:' + 'b' * 64


def ref(key):
    return {'name': key, 'valueFrom': {'configMapKeyRef': {'name': 'hosting-config', 'key': key}}}


def live(flag='true'):
    """The shape ops/runner_rollout.py (removed, 3a3fd94) wrote over the render.sh api Deployment."""
    env = [ref('APP_ENV'), ref('AUTH_ORIGIN'), ref('RESEARCH_ACCESS_POLICY'),
           {'name': 'DATABASE_URL_FILE', 'value': '/run/secrets/database-url'},
           {'name': 'AUTH_TRANSACTION_KEY_FILE', 'value': '/run/secrets/transaction-key'},
           {'name': 'GITHUB_CLIENT_SECRET_FILE', 'value': '/run/secrets/github-secret'},
           ref('API_INTERNAL_CALLBACK_ON_PUBLIC'),
           {'name': 'CODEX_USER_RUNNERS_ENABLE', 'value': 'true'},
           {'name': 'CODEX_USER_RUNNER_MAX_PODS', 'value': '3'},
           {'name': 'CODEX_USER_RUNNER_IDLE_SECONDS', 'value': '900'},
           {'name': 'CODEX_RUNNER_NATIVE_SIZE_GIB', 'value': '4'},
           {'name': 'CODEX_RUNNER_CONTROL_SIZE_GIB', 'value': '1'},
           {'name': 'CODEX_USER_RUNNER_ALLOWLIST', 'value': ALLOW},
           {'name': 'POST_IMAGE_ROOT', 'value': '/var/lib/posts/images/data'},
           {'name': 'CODEX_USER_RUNNER_POOL_CONFIG_FILE', 'value': '/run/pool-private/private/pool.json'},
           {'name': 'RESEARCH_STREAM_ENABLE', 'value': 'true'},
           {'name': 'CODEX_RUNNER_STREAM_TEXT', 'value': 'true'},
           {'name': 'CODEX_RUNNER_STREAM_TRACE', 'value': 'false'},
           {'name': 'CODEX_RUNNER_STREAM_RETIRED', 'value': 'false'},
           {'name': 'STREAM_TRACE', 'value': 'false'},
           {'name': 'RESEARCH_AGENT_API_ENABLE', 'value': flag},
           {'name': 'CODEX_RUNNER_RESEARCH_API_ENABLE', 'value': flag},
           {'name': 'RUNNER_TARGET_IMAGE', 'value': 'runner@sha256:' + 'c' * 64},
           {'name': 'ROLLOUT_MAX_PARALLEL', 'value': '1'}]
    security = {'runAsUser': 10001, 'runAsGroup': 10001, 'runAsNonRoot': True, 'allowPrivilegeEscalation': False,
                'readOnlyRootFilesystem': True, 'capabilities': {'drop': ['ALL']}}
    probe = {'exec': {'command': ['python', '-m', 'app.probe', '/readyz']}, 'timeoutSeconds': 5, 'periodSeconds': 10,
             'successThreshold': 1, 'failureThreshold': 3}
    return {
        'apiVersion': 'apps/v1', 'kind': 'Deployment',
        'metadata': {'name': 'api', 'namespace': 'm2-hosting', 'uid': UID, 'resourceVersion': '81234', 'generation': 14,
                     'annotations': {'deployment.kubernetes.io/revision': '14'}, 'managedFields': [{'manager': 'kubectl'}]},
        'spec': {'replicas': 1, 'revisionHistoryLimit': 3, 'selector': {'matchLabels': {'app': 'hosting-api'}},
                 'strategy': {'rollingUpdate': {'maxSurge': 1, 'maxUnavailable': 0}, 'type': 'RollingUpdate'},
                 'template': {'metadata': {'labels': {'app': 'hosting-api'}}, 'spec': {
                     'serviceAccountName': 'hosting', 'automountServiceAccountToken': False,
                     'securityContext': {'runAsUser': 10001, 'runAsGroup': 10001, 'runAsNonRoot': True, 'fsGroup': 10001,
                                         'fsGroupChangePolicy': 'OnRootMismatch', 'seccompProfile': {'type': 'RuntimeDefault'}},
                     'initContainers': [{'name': 'runner-pool-input', 'image': IMAGE, 'imagePullPolicy': 'Never',
                                         'command': ['python', '-B', '-c', 'from runner.auth import x'], 'securityContext': security,
                                         'volumeMounts': [{'name': 'pool-input', 'mountPath': '/run/pool-input', 'readOnly': True},
                                                          {'name': 'pool-private', 'mountPath': '/run/pool-private'}]}],
                     'containers': [{'name': 'api', 'image': IMAGE, 'imagePullPolicy': 'Never',
                                     'ports': [{'name': 'http', 'containerPort': 8080, 'protocol': 'TCP'}],
                                     'env': env, 'securityContext': security, 'readinessProbe': probe,
                                     'resources': {'requests': {'cpu': '50m', 'memory': '96Mi'}},
                                     'volumeMounts': [{'name': 'tmp', 'mountPath': '/tmp'},
                                                      {'name': 'credentials', 'mountPath': '/run/secrets', 'readOnly': True},
                                                      {'name': 'pool-private', 'mountPath': '/run/pool-private', 'readOnly': True},
                                                      {'name': 'runner-kube', 'mountPath': '/run/runner-kube', 'readOnly': True},
                                                      {'name': 'post-images', 'mountPath': '/var/lib/posts/images'}]}],
                     'volumes': [{'name': 'credentials', 'secret': {'secretName': 'hosting-api', 'defaultMode': 288}},
                                 {'name': 'tmp', 'emptyDir': {'sizeLimit': '32Mi'}},
                                 {'name': 'post-images', 'persistentVolumeClaim': {'claimName': 'hosting-post-images'}},
                                 {'name': 'pool-input', 'secret': {'secretName': 'hosting-runner-pool-v2', 'defaultMode': 288}},
                                 {'name': 'pool-private', 'emptyDir': {'medium': 'Memory', 'sizeLimit': '1Mi'}},
                                 {'name': 'runner-kube', 'projected': {'defaultMode': 288, 'sources': [
                                     {'serviceAccountToken': {'path': 'token', 'expirationSeconds': 3600}},
                                     {'configMap': {'name': 'kube-root-ca.crt', 'items': [{'key': 'ca.crt', 'path': 'ca.crt'}]}}]}}]}}},
        'status': {'observedGeneration': 14, 'readyReplicas': 1}}


def pointer(document, path):
    *parents, last = [part.replace('~1', '/').replace('~0', '~') for part in path.split('/')[1:]]
    for part in parents:
        document = document[int(part)] if isinstance(document, list) else document[part]
    return document, (int(last) if isinstance(document, list) else last)


def apply(document, patch):
    """RFC 6902 subset the renderer emits (test/add/replace/remove): a failed test changes nothing."""
    result = copy.deepcopy(document)
    for op in patch:
        parent, key = pointer(result, op['path'])
        if op['op'] == 'test':
            if parent[key] != op['value']:
                raise AssertionError('test failed at ' + op['path'])
        elif op['op'] in ('add', 'replace'):
            parent[key] = copy.deepcopy(op['value'])
        elif op['op'] == 'remove':
            del parent[key]
        else:
            raise AssertionError(op['op'])
    return result


def server_side(before, after):
    """What the API server changes on its own when the patch lands."""
    after = copy.deepcopy(after)
    after['metadata'].update(resourceVersion='81300', generation=before['metadata']['generation'] + 1,
                             annotations={'deployment.kubernetes.io/revision': '15'})
    after['status'] = {'observedGeneration': 15}
    return after


def test_patch_removes_only_runner_parts_and_keeps_the_rest():
    before = live()
    patch, summary = render(before, 'true')
    assert patch[:3] == [{'op': 'test', 'path': '/metadata/uid', 'value': UID},
                         {'op': 'test', 'path': '/metadata/resourceVersion', 'value': '81234'},
                         {'op': 'test', 'path': '/spec/template/spec/containers/0/name', 'value': 'api'}]
    # Every replace/remove is preceded by a test of the exact array it replaces.
    for index, op in enumerate(patch[3:], 3):
        if op['op'] in ('replace', 'remove'):
            assert patch[index - 1] == {'op': 'test', 'path': op['path'], 'value': pointer(before, op['path'])[0][pointer(before, op['path'])[1]]}
    assert {op['path'] for op in patch if op['op'] != 'test'} == {
        '/spec/template/spec/containers/0/env', '/spec/template/spec/containers/0/volumeMounts',
        '/spec/template/spec/volumes', '/spec/template/spec/initContainers'}
    after = apply(before, patch)
    spec, old = after['spec']['template']['spec'], before['spec']['template']['spec']
    api = spec['containers'][0]
    assert 'initContainers' not in spec
    assert [v['name'] for v in spec['volumes']] == ['credentials', 'tmp', 'post-images']
    assert [m['name'] for m in api['volumeMounts']] == ['tmp', 'credentials', 'post-images']
    assert [e['name'] for e in api['env']] == ['APP_ENV', 'AUTH_ORIGIN', 'RESEARCH_ACCESS_POLICY', 'DATABASE_URL_FILE',
                                               'AUTH_TRANSACTION_KEY_FILE', 'GITHUB_CLIENT_SECRET_FILE', 'POST_IMAGE_ROOT',
                                               'RESEARCH_AGENT_API_ENABLE']
    assert api['env'][-1] == {'name': 'RESEARCH_AGENT_API_ENABLE', 'value': 'true'}
    assert [e for e in api['env'] if e['name'] != 'RESEARCH_AGENT_API_ENABLE'] == \
        [e for e in old['containers'][0]['env'] if e['name'] in {x['name'] for x in api['env']} and e['name'] != 'RESEARCH_AGENT_API_ENABLE']
    for key in ('image', 'imagePullPolicy', 'securityContext', 'readinessProbe', 'resources', 'ports'):
        assert api[key] == old['containers'][0][key]
    for key in ('securityContext', 'serviceAccountName', 'automountServiceAccountToken'):
        assert spec[key] == old[key]
    assert after['spec']['replicas'] == 1 and after['metadata'] == before['metadata']
    assert after == transform(before, 'true')[0]
    assert summary == {'env_removed': sorted(['CODEX_USER_RUNNERS_ENABLE', 'CODEX_USER_RUNNER_MAX_PODS', 'CODEX_USER_RUNNER_IDLE_SECONDS',
                                              'CODEX_RUNNER_NATIVE_SIZE_GIB', 'CODEX_RUNNER_CONTROL_SIZE_GIB', 'CODEX_USER_RUNNER_ALLOWLIST',
                                              'CODEX_USER_RUNNER_POOL_CONFIG_FILE', 'RESEARCH_STREAM_ENABLE', 'CODEX_RUNNER_STREAM_TEXT',
                                              'CODEX_RUNNER_STREAM_TRACE', 'CODEX_RUNNER_STREAM_RETIRED', 'STREAM_TRACE',
                                              'CODEX_RUNNER_RESEARCH_API_ENABLE', 'RUNNER_TARGET_IMAGE', 'ROLLOUT_MAX_PARALLEL',
                                              'API_INTERNAL_CALLBACK_ON_PUBLIC']),
                       'flag': {'before': 'true', 'after': 'true'}, 'initContainers_removed': ['runner-pool-input'],
                       'volumeMounts_removed': ['pool-private', 'runner-kube'],
                       'volumes_removed': ['pool-input', 'pool-private', 'runner-kube']}


def test_a_changed_deployment_refuses_the_patch():
    before = live()
    patch, _ = render(before, 'true')
    for change in (lambda d: d['metadata'].update(resourceVersion='81235'),
                   lambda d: d['metadata'].update(uid='0f6c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a11'),
                   lambda d: d['spec']['template']['spec']['containers'][0]['env'].append({'name': 'X', 'value': '1'})):
        changed = copy.deepcopy(before)
        change(changed)
        with pytest.raises(AssertionError, match='test failed'):
            apply(changed, patch)


def test_rendering_the_patched_object_is_only_tests():
    after = server_side(live(), apply(live(), render(live(), 'true')[0]))
    patch, summary = render(after, 'true')
    assert {op['op'] for op in patch} == {'test'} and len(patch) == 3
    assert summary['env_removed'] == summary['volumes_removed'] == summary['initContainers_removed'] == []


def test_verify_accepts_exactly_the_patch_then_exactly_the_image():
    before = live('false')
    patched = server_side(before, apply(before, render(before, 'false')[0]))
    changed = verify(before, patched, 'patch', enable='false')
    assert all(path.startswith('/spec/template/spec/') for path in changed)
    switched = server_side(patched, patched)
    switched['spec']['template']['spec']['containers'][0]['image'] = NEW_IMAGE
    assert verify(patched, switched, 'image', image=NEW_IMAGE) == ['/spec/template/spec/containers/0/image']
    # Rolling back to the old image on the patched spec is the same check in the other direction.
    assert verify(switched, patched, 'image', image=IMAGE) == ['/spec/template/spec/containers/0/image']


@pytest.mark.parametrize('extra', ['replicas', 'image', 'probe', 'post-images', 'flag', 'uid'])
def test_verify_names_any_other_difference(extra):
    before = live()
    patched = server_side(before, apply(before, render(before, 'true')[0]))
    spec = patched['spec']['template']['spec']
    if extra == 'replicas':
        patched['spec']['replicas'] = 2
    elif extra == 'image':
        spec['containers'][0]['image'] = NEW_IMAGE
    elif extra == 'probe':
        spec['containers'][0]['readinessProbe']['failureThreshold'] = 9
    elif extra == 'post-images':
        spec['volumes'] = [v for v in spec['volumes'] if v['name'] != 'post-images']
    elif extra == 'flag':
        spec['containers'][0]['env'][-1]['value'] = 'false'
    else:
        patched['metadata']['uid'] = '0f6c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a11'
    with pytest.raises(Refused) as error:
        verify(before, patched, 'patch', enable='true')
    assert ALLOW not in str(error.value) and 'sha256:' not in str(error.value)


def test_verify_image_refuses_mutable_refs_and_extra_changes():
    before = live()
    after = copy.deepcopy(before)
    after['spec']['template']['spec']['containers'][0]['image'] = 'anxious-api:latest'
    with pytest.raises(Refused):
        verify(before, after, 'image', image='anxious-api:latest')
    after['spec']['template']['spec']['containers'][0]['image'] = NEW_IMAGE
    after['spec']['template']['spec']['containers'][0]['env'].pop()
    with pytest.raises(Refused, match='unexpected'):
        verify(before, after, 'image', image=NEW_IMAGE)


def edit(mutate):
    value = live()
    mutate(value['spec']['template']['spec'])
    return value


@pytest.mark.parametrize('name,deployment,enable', [
    ('flag change', live('true'), 'false'),
    ('flag not literal', edit(lambda s: s['containers'][0]['env'].__setitem__(
        next(i for i, e in enumerate(s['containers'][0]['env']) if e['name'] == 'RESEARCH_AGENT_API_ENABLE'),
        ref('RESEARCH_AGENT_API_ENABLE'))), 'true'),
    ('bad flag', live(), 'yes'),
    ('unknown initContainer', edit(lambda s: s['initContainers'].append({'name': 'other', 'image': IMAGE})), 'true'),
    ('unknown secret volume', edit(lambda s: s['volumes'].append({'name': 'extra', 'secret': {'secretName': 'hosting-x'}})), 'true'),
    ('unknown token volume', edit(lambda s: s['volumes'].append({'name': 'kube2', 'projected': {'sources': [
        {'serviceAccountToken': {'path': 'token'}}]}})), 'true'),
    ('second container', edit(lambda s: s['containers'].append({'name': 'sidecar', 'image': IMAGE})), 'true'),
    ('mount without volume', edit(lambda s: s['containers'][0]['volumeMounts'].append({'name': 'gone', 'mountPath': '/g'})), 'true'),
    ('envFrom without its dump', edit(lambda s: s['containers'][0].__setitem__('envFrom', [{'configMapRef': {'name': 'hosting-config'}}])), 'true'),
])
def test_unreviewed_shapes_refuse(name, deployment, enable):
    with pytest.raises(Refused):
        render(deployment, enable)


def test_envfrom_configmap_with_chatbot_keys_refuses():
    deployment = edit(lambda s: s['containers'][0].__setitem__('envFrom', [{'configMapRef': {'name': 'hosting-config'}}]))
    clean = {'metadata': {'name': 'hosting-config'}, 'data': {'APP_ENV': 'production'}}
    render(deployment, 'true', clean)
    for key in ('CODEX_USER_RUNNERS_ENABLE', 'RESEARCH_AGENT_API_ENABLE', 'STREAM_TRACE', 'API_INTERNAL_CALLBACK_ON_PUBLIC'):
        with pytest.raises(Refused):
            render(deployment, 'true', {'metadata': {'name': 'hosting-config'}, 'data': {'APP_ENV': 'x', key: 'true'}})


def test_dump_without_identity_refuses():
    deployment = live()
    del deployment['metadata']['resourceVersion']
    with pytest.raises(Refused):
        render(deployment, 'true')


def test_cli_prints_names_only_and_refuses_with_rc1(tmp_path, capsys):
    path = tmp_path / 'api.json'
    path.write_text(json.dumps(live()))
    assert main(['render', 'true', str(path)]) == 0
    out, err = capsys.readouterr()
    assert json.loads(out)[0]['value'] == UID
    assert ALLOW not in err and 'CODEX_USER_RUNNER_ALLOWLIST' in err
    assert main(['render', 'false', str(path)]) == 1
    assert capsys.readouterr().err.startswith('REFUSED: ')
    after = tmp_path / 'after.json'
    after.write_text(json.dumps(server_side(live(), apply(live(), render(live(), 'true')[0]))))
    assert main(['verify', str(path), str(after), '--expect', 'patch', '--enable', 'true']) == 0
    assert json.loads(capsys.readouterr().out)['pass'] is True
    assert main(['verify', str(path), str(after), '--expect', 'image', '--image', NEW_IMAGE]) == 1
    assert main(['verify', str(path), str(after), '--expect', 'patch', '--bogus', 'x']) == 1


def test_restore_puts_the_pre_patch_template_back_after_patch_and_image():
    """Rollback before 0012: from the patched spec with the new image back to the saved pre-window spec."""
    original = live()
    patched = server_side(original, apply(original, render(original, 'true')[0]))
    switched = server_side(patched, patched)
    switched['spec']['template']['spec']['containers'][0]['image'] = NEW_IMAGE
    patch = restore(original, switched)
    assert patch[:2] == [{'op': 'test', 'path': '/metadata/uid', 'value': UID},
                         {'op': 'test', 'path': '/metadata/resourceVersion', 'value': switched['metadata']['resourceVersion']}]
    back = server_side(switched, apply(switched, patch))
    assert back['spec']['template'] == original['spec']['template']
    assert verify(switched, back, 'restore', original=original)
    drift = copy.deepcopy(back)
    drift['spec']['replicas'] = 0
    with pytest.raises(Refused, match='unexpected'):
        verify(switched, drift, 'restore', original=original)
    with pytest.raises(Refused):
        verify(switched, back, 'restore')
    stale = copy.deepcopy(switched)
    stale['metadata']['resourceVersion'] = '1'
    with pytest.raises(AssertionError, match='test failed'):
        apply(stale, patch)
    other = copy.deepcopy(switched)
    other['metadata']['uid'] = '0f6c1d1e-6a8b-4c55-9b1a-2b7d8f6e4a11'
    with pytest.raises(Refused):
        restore(original, other)


def test_restore_cli(tmp_path, capsys):
    original, current = tmp_path / 'original.json', tmp_path / 'current.json'
    original.write_text(json.dumps(live()))
    current.write_text(json.dumps(server_side(live(), apply(live(), render(live(), 'true')[0]))))
    assert main(['restore', str(original), str(current)]) == 0
    assert json.loads(capsys.readouterr().out)[2]['path'] == '/spec/template/spec'
    assert main(['restore', str(original)]) == 1


def swap_volume(name, value):
    def change(spec):
        spec['volumes'] = [dict(value, name=name) if v['name'] == name else v for v in spec['volumes']]
    return change


@pytest.mark.parametrize('name,change', [
    ('pool-input as a PVC', swap_volume('pool-input', {'persistentVolumeClaim': {'claimName': 'something'}})),
    ('pool-input other Secret', swap_volume('pool-input', {'secret': {'secretName': 'hosting-api'}})),
    ('pool-private on disk', swap_volume('pool-private', {'emptyDir': {'sizeLimit': '1Mi'}})),
    ('runner-kube other sources', swap_volume('runner-kube', {'projected': {'sources': [
        {'serviceAccountToken': {'path': 'token'}}]}})),
    ('runner-kube as a hostPath', swap_volume('runner-kube', {'hostPath': {'path': '/run/runner-kube'}})),
    ('api mount moved', lambda s: s['containers'][0]['volumeMounts'].__setitem__(
        2, {'name': 'pool-private', 'mountPath': '/somewhere', 'readOnly': True})),
    ('api mount writable', lambda s: s['containers'][0]['volumeMounts'].__setitem__(
        3, {'name': 'runner-kube', 'mountPath': '/run/runner-kube'})),
    ('api mounts pool-input', lambda s: s['containers'][0]['volumeMounts'].append(
        {'name': 'pool-input', 'mountPath': '/run/pool-input', 'readOnly': True})),
    ('init mounts more', lambda s: s['initContainers'][0]['volumeMounts'].append({'name': 'tmp', 'mountPath': '/tmp'})),
    ('init mounts less', lambda s: s['initContainers'][0]['volumeMounts'].pop()),
    ('init mount twice', lambda s: s['initContainers'][0]['volumeMounts'].append(
        {'name': 'pool-private', 'mountPath': '/run/pool-private'})),
    ('older writer volume', lambda s: s['volumes'].append({'name': 'runner-input', 'emptyDir': {}})),
    ('older writer init', lambda s: s['initContainers'].append({'name': 'runner-private-input', 'image': IMAGE})),
])
def test_runner_names_qualify_only_in_their_reviewed_shape(name, change):
    """review B5 r1 major: a runner-like name with another source, path or link is not removed, it refuses."""
    with pytest.raises(Refused):
        render(edit(change), 'true')


def web(image=IMAGE):
    value = {'apiVersion': 'apps/v1', 'kind': 'Deployment',
             'metadata': {'name': 'web', 'namespace': 'm2-hosting', 'uid': '1a2b3c4d-1111-4222-8333-444455556666',
                          'resourceVersion': '9001', 'generation': 3},
             'spec': {'replicas': 1, 'template': {'metadata': {'labels': {'app': 'hosting-web'}}, 'spec': {
                 'containers': [{'name': 'web', 'image': image, 'imagePullPolicy': 'Never',
                                 'env': [{'name': 'PORT', 'value': '8080'}]}]}}}}
    return value


def test_web_image_switch_and_back_verify():
    """review B5 r1 blocker: ② and R1 switch web too; only its one image may change."""
    before = web()
    after = server_side(before, before)
    after['spec']['template']['spec']['containers'][0]['image'] = NEW_IMAGE
    assert verify(before, after, 'image', image=NEW_IMAGE) == ['/spec/template/spec/containers/0/image']
    assert verify(after, server_side(after, before), 'image', image=IMAGE) == ['/spec/template/spec/containers/0/image']
    extra = copy.deepcopy(after)
    extra['spec']['template']['spec']['containers'][0]['env'].append({'name': 'X', 'value': '1'})
    with pytest.raises(Refused, match='unexpected'):
        verify(before, extra, 'image', image=NEW_IMAGE)
    with pytest.raises(Refused):
        verify(before, after, 'image', image=IMAGE)  # the image that is not there
    renamed = copy.deepcopy(before)
    renamed['spec']['template']['spec']['containers'][0]['name'] = 'api'
    with pytest.raises(Refused):
        verify(renamed, renamed, 'image', image=IMAGE)
    for value in (web(), live()):
        value['metadata']['name'] = 'other'
        with pytest.raises(Refused):
            verify(value, value, 'image', image=IMAGE)
    with pytest.raises(Refused):
        render(web(), 'true')  # the patch and restore stay api-only
    with pytest.raises(Refused):
        restore(web(), web())


def test_envfrom_template_round_trip_needs_the_configmap_dump_everywhere():
    """review B5 r1 blocker: the render.sh api template keeps envFrom: hosting-config; render and verify both take it."""
    before = edit(lambda s: s['containers'][0].__setitem__('envFrom', [{'configMapRef': {'name': 'hosting-config'}}]))
    configmap = {'metadata': {'name': 'hosting-config'}, 'data': {'APP_ENV': 'production', 'AUTH_ORIGIN': 'https://x'}}
    with pytest.raises(Refused):
        render(before, 'true')
    patch, _ = render(before, 'true', configmap)
    after = server_side(before, apply(before, patch))
    assert after['spec']['template']['spec']['containers'][0]['envFrom'] == [{'configMapRef': {'name': 'hosting-config'}}]
    assert verify(before, after, 'patch', enable='true', configmap=configmap)
    with pytest.raises(Refused):
        verify(before, after, 'patch', enable='true')


def test_verify_pod_is_the_patched_template_unrouted_and_read_only():
    """review B5 r1 blocker: 0012 is checked by a Pod no Service selects, before writes resume."""
    from ops.api_env_patch import verify_pod
    level = 's0:c734,c826'
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    pod = verify_pod(patched, level)
    assert pod['metadata'] == {'name': 'issue124-verify', 'namespace': 'm2-hosting', 'labels': {'app': 'hosting-ops'}}
    spec, template = pod['spec'], patched['spec']['template']['spec']
    assert spec['restartPolicy'] == 'Never' and spec['activeDeadlineSeconds'] == 3600
    assert spec['containers'][0]['image'] == template['containers'][0]['image']
    assert spec['containers'][0]['env'] == template['containers'][0]['env']
    assert {'name': 'post-images', 'persistentVolumeClaim': {'claimName': 'hosting-post-images', 'readOnly': True}} in spec['volumes']
    assert {'name': 'post-images', 'mountPath': '/var/lib/posts/images', 'readOnly': True} in spec['containers'][0]['volumeMounts']
    # #128: the image volume's level on the Pod; every other securityContext field is the template's
    assert spec['securityContext'] == {**template['securityContext'], 'seLinuxOptions': {'level': level}}
    assert spec['containers'][0]['securityContext'] == template['containers'][0]['securityContext']
    assert 'seLinuxOptions' not in template['securityContext']  # the dump is not modified
    assert patched['spec']['template']['spec']['volumes'] == template['volumes']  # the dump is not modified
    with pytest.raises(Refused):
        verify_pod(live(), level)  # the pre-patch spec still has the runner initContainer
    with pytest.raises(Refused):
        verify_pod(web(), level)


@pytest.mark.parametrize('level', [None, '', 's0', 's0:c734', 's0:c826,c734', 's0:c734,c734', 's0:c1,c1024',
                                   's0:c01,c2', 's0:c1,c2,c3', 's0-s0:c1,c2', 's1:c1,c2', ' s0:c1,c2', 's0:c1,c2\n'])
def test_verify_pod_refuses_a_level_that_is_not_two_ascending_categories(level):
    """#128: only s0:cA,cB with A < B <= 1023, the shape the runtime gives a container (and the node read checks)."""
    from ops.api_env_patch import verify_pod
    with pytest.raises(Refused):
        verify_pod(server_side(live(), apply(live(), render(live(), 'true')[0])), level)


def test_verify_pod_refuses_selinux_options_of_its_own_and_any_other_claim():
    """#128: one level fits one volume; a template that sets SELinux options itself is not the reviewed one."""
    from ops.api_env_patch import verify_pod
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    for place in ('pod', 'container'):
        changed = copy.deepcopy(patched)
        spec = changed['spec']['template']['spec']
        (spec if place == 'pod' else spec['containers'][0])['securityContext']['seLinuxOptions'] = {'level': 's0:c1,c2'}
        with pytest.raises(Refused):
            verify_pod(changed, 's0:c1,c2')
    extra = copy.deepcopy(patched)
    extra['spec']['template']['spec']['volumes'].append({'name': 'other', 'persistentVolumeClaim': {'claimName': 'other'}})
    with pytest.raises(Refused):
        verify_pod(extra, 's0:c1,c2')
    renamed = copy.deepcopy(patched)
    for volume in renamed['spec']['template']['spec']['volumes']:
        if 'persistentVolumeClaim' in volume:
            volume['persistentVolumeClaim']['claimName'] = 'hosting-post-images-restore-x'
    with pytest.raises(Refused):
        verify_pod(renamed, 's0:c1,c2')


def _without_mount(spec):
    spec['containers'][0]['volumeMounts'] = [m for m in spec['containers'][0]['volumeMounts'] if m['name'] != 'post-images']


def _mount(spec, **change):
    for mount in spec['containers'][0]['volumeMounts']:
        if mount['name'] == 'post-images':
            mount.update(change)


@pytest.mark.parametrize('change', [
    _without_mount,                                                       # claim declared, image path not mounted
    lambda spec: _mount(spec, subPath='data'),                            # part of the claim only
    lambda spec: _mount(spec, mountPath='/var/lib/posts'),                # another path
    lambda spec: _mount(spec, mountPropagation='HostToContainer'),
    lambda spec: spec['containers'][0]['volumeMounts'].append({'name': 'post-images', 'mountPath': '/x'}),
    lambda spec: spec['volumes'].append({'name': 'scratch', 'csi': {'driver': 'local.csi.openebs.io'}}),
    lambda spec: spec['volumes'].append({'name': 'host', 'hostPath': {'path': '/var/lib/rancher'}}),
    lambda spec: spec['volumes'].append({'name': 'eph', 'ephemeral': {'volumeClaimTemplate': {'spec': {}}}}),
    lambda spec: spec['volumes'].append({'name': 'token', 'projected': {'sources': [{'serviceAccountToken': {'path': 't'}}]}}),
    lambda spec: spec['volumes'].append({'name': 'two', 'secret': {'secretName': 'a'}, 'emptyDir': {}}),
    lambda spec: spec['containers'][0].update(volumeDevices=[{'name': 'post-images', 'devicePath': '/dev/x'}]),
])
def test_verify_pod_refuses_any_other_storage_or_image_mount(change):
    """#128 review major: the image claim is mounted once, whole, at the image path; no other storage source."""
    from ops.api_env_patch import verify_pod
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    change(patched['spec']['template']['spec'])
    with pytest.raises(Refused):
        verify_pod(patched, 's0:c1,c2')


def test_verify_pod_takes_secret_configmap_emptydir_and_projected_secret():
    from ops.api_env_patch import verify_pod
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    patched['spec']['template']['spec']['volumes'] += [
        {'name': 'cm', 'configMap': {'name': 'x'}},
        {'name': 'mix', 'projected': {'sources': [{'secret': {'name': 'a'}}, {'configMap': {'name': 'b'}}]}}]
    assert verify_pod(patched, 's0:c1,c2')['spec']['securityContext']['seLinuxOptions'] == {'level': 's0:c1,c2'}


def test_verify_pod_cli_requires_the_level(tmp_path, capsys):
    current = tmp_path / 'api-new.json'
    current.write_text(json.dumps(server_side(live(), apply(live(), render(live(), 'true')[0]))))
    assert main(['verify-pod', str(current)]) == 1
    assert main(['verify-pod', str(current), '--selinux-level', 's0:c9,c3']) == 1
    capsys.readouterr()
    assert main(['verify-pod', str(current), '--selinux-level', 's0:c3,c9']) == 0
    pod = json.loads(capsys.readouterr().out)
    assert pod['spec']['securityContext']['seLinuxOptions'] == {'level': 's0:c3,c9'}


@pytest.mark.parametrize('path', ['/var/lib/posts/images', '/var/lib/posts/images/data', '/var/lib/posts/images/',
                                  '//var/lib/posts/images/data', '/var/lib/posts/images/x/../data'])
def test_verify_pod_refuses_a_volume_covering_the_image_path(path):
    """#128 review r2: an emptyDir at or under the image path would hide the claim's data from the checks."""
    from ops.api_env_patch import verify_pod
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    spec = patched['spec']['template']['spec']
    spec['volumes'].append({'name': 'cover', 'emptyDir': {}})
    spec['containers'][0]['volumeMounts'].append({'name': 'cover', 'mountPath': path})
    with pytest.raises(Refused):
        verify_pod(patched, 's0:c1,c2')


@pytest.mark.parametrize('path', ['/var/lib/posts/images2', '/var/lib/posts', '/var/lib/posts/other', '/tmp/images'])
def test_verify_pod_keeps_sibling_mounts(path):
    from ops.api_env_patch import verify_pod
    patched = server_side(live(), apply(live(), render(live(), 'true')[0]))
    spec = patched['spec']['template']['spec']
    spec['volumes'].append({'name': 'side', 'emptyDir': {}})
    spec['containers'][0]['volumeMounts'].append({'name': 'side', 'mountPath': path})
    assert verify_pod(patched, 's0:c1,c2')['spec']['restartPolicy'] == 'Never'
