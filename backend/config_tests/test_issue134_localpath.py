"""#134: the local-path helper fix, its checks and the cause classifier (shapes only: no SELinux here)."""
import json
import subprocess
import sys

import pytest

from ops import issue134_localpath as lp

ROOT = '/var/lib/rancher/k3s/storage'
# k3s v1.36.4+k3s1 manifests/local-storage.yaml, as the ConfigMap holds it with no system default registry.
HELPER = ('apiVersion: v1\nkind: Pod\nmetadata:\n  name: helper-pod\nspec:\n  containers:\n  - name: helper-pod\n'
          '    image: "rancher/mirrored-library-busybox:1.37.0"\n    imagePullPolicy: IfNotPresent')
SETUP = '#!/bin/sh\nset -eu\nmkdir -m 0777 -p "${VOL_DIR}"\nchmod 700 "${VOL_DIR}/.."'
TEARDOWN = '#!/bin/sh\nset -eu\nrm -rf "${VOL_DIR}"'
CONFIG = '{\n  "nodePathMap":[\n  {\n    "node":"DEFAULT_PATH_FOR_NON_LISTED_NODES",\n    "paths":["%s"]\n  }\n  ]\n}'


def cm(helper=HELPER, **data):
    values = {'config.json': CONFIG % ROOT, 'setup': SETUP, 'teardown': TEARDOWN, 'helperPod.yaml': helper}
    values.update(data)
    return {'kind': 'ConfigMap', 'apiVersion': 'v1', 'data': values,
            'metadata': {'name': 'local-path-config', 'namespace': 'kube-system', 'uid': 'cm-uid-1'}}


def dump(tmp_path, name, doc):
    path = tmp_path / name
    path.write_text(json.dumps(doc) if not isinstance(doc, str) else doc)
    return str(path)


def apply(doc, patch):
    """RFC 6902 test/replace, as the API server applies kubectl's --type=json patch."""
    doc = json.loads(json.dumps(doc))
    for op in patch:
        keys = op['path'].strip('/').split('/')
        parent = doc
        for key in keys[:-1]:
            parent = parent[key]
        if op['op'] == 'test':
            assert parent[keys[-1]] == op['value'], 'test op failed: %s' % op['path']
        else:
            assert op['op'] == 'replace' and keys[-1] in parent
            parent[keys[-1]] = op['value']
    return doc


def run(*argv):
    return lp.main(list(argv))


def test_patch_adds_only_the_level_and_verify_then_passes(tmp_path, capsys):
    before = cm()
    out = tmp_path / 'patch.json'
    assert run('patch', dump(tmp_path, 'cm.json', before), str(out)) == 0
    text = capsys.readouterr().out
    assert 'local-path root: %s' % ROOT in text and 'PATCH WRITTEN' in text
    patch = json.loads(out.read_text())
    assert [op['op'] for op in patch] == ['test', 'test', 'replace']
    assert patch[0] == {'op': 'test', 'path': '/metadata/uid', 'value': 'cm-uid-1'}
    after = apply(before, patch)
    assert after['data']['helperPod.yaml'] == HELPER.replace(
        '\nspec:\n', '\nspec:\n  securityContext:\n    seLinuxOptions:\n      level: "s0:c0.c1023"\n')
    assert {k: v for k, v in after['data'].items() if k != 'helperPod.yaml'} == \
        {k: v for k, v in before['data'].items() if k != 'helperPod.yaml'}
    assert run('verify', dump(tmp_path, 'after.json', after)) == 0
    assert 'FIXED:' in capsys.readouterr().out
    assert run('patch', dump(tmp_path, 'after2.json', after), str(tmp_path / 'p2.json')) == 0
    assert 'ALREADY FIXED' in capsys.readouterr().out and not (tmp_path / 'p2.json').exists()


def test_the_patch_fails_on_a_concurrent_change(tmp_path):
    before = cm()
    out = tmp_path / 'patch.json'
    assert run('patch', dump(tmp_path, 'cm.json', before), str(out)) == 0
    patch = json.loads(out.read_text())
    changed = cm(helper=HELPER + '\n')
    with pytest.raises(AssertionError, match='test op failed'):
        apply(changed, patch)
    other = cm()
    other['metadata']['uid'] = 'recreated'
    with pytest.raises(AssertionError, match='test op failed'):
        apply(other, patch)


def test_rollback_restores_the_k3s_default_exactly(tmp_path, capsys):
    before = cm()
    run('patch', dump(tmp_path, 'cm.json', before), str(tmp_path / 'patch.json'))
    fixed = apply(before, json.loads((tmp_path / 'patch.json').read_text()))
    assert run('rollback', dump(tmp_path, 'fixed.json', fixed), str(tmp_path / 'back.json')) == 0
    assert apply(fixed, json.loads((tmp_path / 'back.json').read_text())) == before
    assert run('verify', dump(tmp_path, 'before.json', before)) == 1
    assert 'fix is not live' in capsys.readouterr().out
    assert run('rollback', dump(tmp_path, 'before2.json', before), str(tmp_path / 'b2.json')) == 0
    assert 'ALREADY PLAIN' in capsys.readouterr().out


@pytest.mark.parametrize('registry', ['', 'registry.example:5000/'])
def test_a_system_default_registry_prefix_is_accepted(tmp_path, registry):
    helper = HELPER.replace('"rancher/', '"%srancher/' % registry)
    assert run('patch', dump(tmp_path, 'cm.json', cm(helper=helper)), str(tmp_path / 'p.json')) == 0


@pytest.mark.parametrize('change, match', [
    (dict(teardown='#!/bin/sh\nset -eu\nrm -rf /'), 'setup or teardown'),
    (dict(setup=SETUP + '\nchmod 777 /'), 'setup or teardown'),
    (dict(helper=HELPER + '\n    securityContext:\n      privileged: true'), 'neither the k3s default'),
    (dict(helper=HELPER.replace('IfNotPresent', 'Always')), 'neither the k3s default'),
    (dict(helper=HELPER.replace('busybox', 'alpine')), 'neither the k3s default'),
    (dict(helper=HELPER.replace('spec:\n', 'spec:\n  hostPID: true\n')), 'neither the k3s default'),
    (dict(helper=HELPER.replace('spec:\n', 'spec:\n  securityContext:\n    seLinuxOptions:\n      level: "s0:c1.c1023"\n')),
     'neither the k3s default'),
    (dict(helper=HELPER.replace('spec:\n', 'spec:\n  securityContext:\n    seLinuxOptions:\n      type: spc_t\n')),
     'neither the k3s default'),
    (dict(**{'config.json': CONFIG % 'relative/path'}), 'normalized absolute'),
    (dict(**{'config.json': CONFIG % '/'}), 'normalized absolute'),
    (dict(**{'config.json': '{"nodePathMap":[], "sharedFileSystemPath":"/x"}'}), 'one default node path map'),
    (dict(**{'config.json': 'not json'}), 'not JSON'),
])
def test_anything_but_the_expected_shape_refuses(tmp_path, capsys, change, match):
    helper = change.pop('helper', HELPER)
    doc = cm(helper=helper, **change)
    rc = run('patch', dump(tmp_path, 'cm.json', doc), str(tmp_path / 'p.json'))
    assert rc == 1 and match in capsys.readouterr().out
    assert not (tmp_path / 'p.json').exists()


def test_other_objects_and_extra_keys_refuse(tmp_path, capsys):
    other = cm()
    other['metadata']['name'] = 'something-else'
    assert run('verify', dump(tmp_path, 'a.json', other)) == 1
    extra = cm()
    extra['data']['extra'] = 'x'
    assert run('verify', dump(tmp_path, 'b.json', extra)) == 1
    assert 'keys are not exactly' in capsys.readouterr().out


def test_trailing_whitespace_from_a_block_scalar_is_tolerated(tmp_path):
    assert run('patch', dump(tmp_path, 'cm.json', cm(helper=HELPER + '\n', setup=SETUP + '\n')),
               str(tmp_path / 'p.json')) == 0


def test_an_unreadable_input_is_rc_2(tmp_path, capsys):
    assert run('verify', str(tmp_path / 'missing.json')) == 2
    assert run('verify', dump(tmp_path, 'x.json', '{')) == 2
    assert run('nonsense') == 2


def test_the_tool_runs_isolated_as_on_the_node(tmp_path):
    """The node runs `python3 -I -B backend/ops/issue134_localpath.py`: standard library only."""
    done = subprocess.run([sys.executable, '-I', '-B', lp.__file__, 'verify', dump(tmp_path, 'cm.json', cm())],
                          stdout=subprocess.PIPE, check=False)
    assert done.returncode == 1 and b'fix is not live' in done.stdout


# --- inventory ---------------------------------------------------------------------------------------------------

def pv(name, policy='Delete', phase='Bound', ns='m2-hosting', claim='c', uid='claim-uid', path=None,
       provisioner='rancher.io/local-path', source='local'):
    path = path or '%s/pvc-%s_%s_%s' % (ROOT, uid, ns, claim)
    return {'kind': 'PersistentVolume', 'apiVersion': 'v1',
            'metadata': {'name': name, 'uid': 'pv-uid-' + name,
                         'annotations': {'pv.kubernetes.io/provisioned-by': provisioner}},
            'spec': {'persistentVolumeReclaimPolicy': policy, 'storageClassName': 'local-path',
                     source: {'path': path}, 'claimRef': {'namespace': ns, 'name': claim, 'uid': uid}},
            'status': {'phase': phase}}


def test_inventory_lists_local_path_pvs_and_counts_delete(tmp_path, capsys):
    items = [pv('pvc-b', 'Retain'), pv('pvc-a'), pv('other', provisioner='ebs.csi')]
    assert run('inventory', dump(tmp_path, 'pvs.json', {'kind': 'List', 'items': items})) == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].startswith('pvc-a Delete Bound m2-hosting/c class=local-path path=%s/' % ROOT)
    assert lines[1].startswith('pvc-b Retain')
    assert lines[-1] == 'local-path PVs: 2, of them Delete: 1 (only these ever run the delete helper)'


# --- manual path names -------------------------------------------------------------------------------------------

def manual(tmp_path, target, root=ROOT, pvs=(), pvcs=(), pods=()):
    lists = [dump(tmp_path, name, {'kind': 'List', 'items': list(found)})
             for name, found in (('pvs.json', [target] + list(pvs)), ('pvcs.json', pvcs), ('pods.json', pods))]
    return run('manual', dump(tmp_path, 'pv.json', target), *lists, root)


def pod(ns='m2-hosting', claim=None, host=None, name='p'):
    volumes = [{'name': 'v', 'persistentVolumeClaim': {'claimName': claim}}] if claim else []
    volumes += [{'name': 'h', 'hostPath': {'path': host}}] if host else []
    return {'kind': 'Pod', 'metadata': {'namespace': ns, 'name': name}, 'spec': {'volumes': volumes}}


def test_manual_prints_the_names_of_a_released_delete_pv(tmp_path, capsys):
    others = dict(pvs=[pv('pvc-y', claim='d', uid='u2')], pvcs=[{'kind': 'PersistentVolumeClaim', 'metadata': {
        'uid': 'u2'}, 'spec': {'volumeName': 'pvc-y'}}], pods=[pod(claim='d'), pod(ns='other', claim='c'),
                                                               pod(host='/var/lib/rancher/k3s/storage2')])
    assert manual(tmp_path, pv('pvc-x', phase='Released'), **others) == 0
    out = capsys.readouterr().out.splitlines()
    assert out == ['PV pvc-x uid pv-uid-pvc-x', 'claim m2-hosting/c uid claim-uid',
                   'DIR %s/pvc-claim-uid_m2-hosting_c' % ROOT]


@pytest.mark.parametrize('kwargs, root, match', [
    (dict(phase='Bound'), ROOT, 'not a Released Delete PV'),
    (dict(phase='Released', policy='Retain'), ROOT, 'not a Released Delete PV'),
    (dict(phase='Released', source='hostPath'), ROOT, 'not a local PV'),
    (dict(phase='Released', path=ROOT + '/elsewhere'), ROOT, 'is not'),
    (dict(phase='Released', path=ROOT + '/pvc-claim-uid_m2-hosting_c/..'), ROOT, 'is not'),
    (dict(phase='Released', provisioner='other'), ROOT, 'not a local-path'),
    (dict(phase='Released'), ROOT + '/', 'normalized absolute'),
    (dict(phase='Released'), 'var/lib', 'normalized absolute'),
])
def test_manual_refuses_anything_else(tmp_path, capsys, kwargs, root, match):
    assert manual(tmp_path, pv('pvc-x', **kwargs), root=root) == 1
    assert match in capsys.readouterr().out


@pytest.mark.parametrize('others, match', [
    (dict(pvcs=[{'kind': 'PersistentVolumeClaim', 'metadata': {'uid': 'claim-uid'}, 'spec': {}}]), 'a PVC still'),
    (dict(pvcs=[{'kind': 'PersistentVolumeClaim', 'metadata': {'uid': 'u9'}, 'spec': {'volumeName': 'pvc-x'}}]),
     'a PVC still'),
    (dict(pvs=[pv('pvc-z', path=ROOT + '/pvc-claim-uid_m2-hosting_c/sub')]), 'PV pvc-z uses a path'),
    (dict(pvs=[pv('pvc-z', path=ROOT)]), 'PV pvc-z uses a path'),
    (dict(pods=[pod(claim='c')]), 'Pod m2-hosting/p uses the claim'),
    (dict(pods=[pod(ns='kube-system', host=ROOT, name='helper-pod-delete-pvc-x')]), 'hostPath overlapping'),
    (dict(pods=[pod(host=ROOT + '/pvc-claim-uid_m2-hosting_c/x')]), 'hostPath overlapping'),
    (dict(pods=[pod(host='/')]), 'hostPath overlapping'),
    (dict(pods=[{'kind': 'Service', 'metadata': {}}]), 'objects other than Pod'),
])
def test_manual_refuses_while_anything_still_uses_it(tmp_path, capsys, others, match):
    assert manual(tmp_path, pv('pvc-x', phase='Released'), **others) == 1
    assert match in capsys.readouterr().out


# --- cause -------------------------------------------------------------------------------------------------------

VOL = ROOT + '/pvc-d7e80ee8_ns_c'
DIR_CTX = 'system_u:object_r:container_file_t:s0:c235,c1007\n'
LOG = "rm: can't remove '%s/probe': Permission denied\nrm: can't remove '%s': Directory not empty\n" % (VOL, VOL)
AVC_LINE = ('type=AVC msg=audit(1765500000.123:4567): avc:  denied  { remove_name } for  pid=4242 comm="rm" '
            'name="probe" dev="dm-0" ino=358479064 scontext=system_u:system_r:container_t:s0:c12,c345 '
            'tcontext=system_u:object_r:container_file_t:s0:c235,c1007 tclass=dir permissive=0\n')


def helper_pod(phase='Failed', name='helper-pod-delete-pvc-d7e80ee8', exit_code=1, vol=VOL):
    return {'kind': 'Pod', 'metadata': {'name': name, 'namespace': 'kube-system'},
            'spec': {'containers': [{'name': 'helper-pod', 'env': [{'name': 'VOL_DIR', 'value': vol}]}]},
            'status': {'phase': phase, 'containerStatuses': [
                {'state': {'terminated': {'exitCode': exit_code}}}]}}


def cause(tmp_path, pod=None, log=LOG, avc=AVC_LINE, dirctx=DIR_CTX):
    return run('cause', dump(tmp_path, 'pod.json', pod or helper_pod()), dump(tmp_path, 'log.txt', log),
               dump(tmp_path, 'avc.txt', avc), dump(tmp_path, 'dir.txt', dirctx))


def test_cause_selinux_when_everything_agrees(tmp_path, capsys):
    assert cause(tmp_path) == 0
    assert capsys.readouterr().out.strip() == (
        'CAUSE: SELinux MCS. The helper ran at s0:c12,c345, the volume %s carries s0:c235,c1007, rm was denied.'
        % VOL)


@pytest.mark.parametrize('kwargs, reason', [
    (dict(pod=helper_pod(phase='Succeeded', exit_code=0)), 'did not fail'),
    (dict(log="rm: can't remove '%s': Read-only file system\n" % VOL), 'Permission denied'),
    (dict(log=''), 'Permission denied'),
    (dict(avc=''), 'no enforced AVC denial'),
    (dict(avc='<no matches>\n'), 'no enforced AVC denial'),
    (dict(avc=AVC_LINE.replace('permissive=0', 'permissive=1')), 'no enforced AVC denial'),
    (dict(avc=AVC_LINE.replace('comm="rm"', 'comm="sh"')), 'no enforced AVC denial'),
    (dict(avc=AVC_LINE.replace('c235,c1007 tclass', 'c1,c2 tclass')), 'no enforced AVC denial'),
    (dict(avc=AVC_LINE.replace('container_t:s0:c12,c345', 'container_t:s0:c235,c1007')), 'no enforced AVC'),
    (dict(avc=AVC_LINE.replace(':container_t:', ':spc_t:')), 'no enforced AVC denial'),
])
def test_cause_not_shown_stops(tmp_path, capsys, kwargs, reason):
    assert cause(tmp_path, **kwargs) == 1
    out = capsys.readouterr().out
    assert out.startswith('NOT SHOWN: ') and reason in out and 'report to PM' in out


@pytest.mark.parametrize('kwargs, match', [
    (dict(pod=helper_pod(name='helper-pod-create-pvc-x')), 'not a local-path delete helper'),
    (dict(pod=helper_pod(vol='relative')), 'no absolute VOL_DIR'),
    (dict(dirctx='?\n'), 'not an SELinux context'),
    (dict(dirctx='system_u:object_r:container_file_t:s0\n'), 'two categories'),
    (dict(dirctx='system_u:object_r:var_lib_t:s0:c1,c2\n'), 'two categories'),
])
def test_cause_refuses_inputs_of_another_shape(tmp_path, capsys, kwargs, match):
    assert cause(tmp_path, **kwargs) == 1
    assert match in capsys.readouterr().out


def test_cause_reads_ranges_in_the_audit_log(tmp_path):
    avc = 'noise line\n' + AVC_LINE.replace('container_t:s0:c12,c345', 'container_t:s0-s0:c12,c345')
    assert cause(tmp_path, avc=avc) == 0


# --- probe objects -----------------------------------------------------------------------------------------------

def test_probe_writes_restricted_disposable_objects(tmp_path, capsys):
    out = tmp_path / 'a'
    assert run('probe', 'r202612131200', 'a', str(out)) == 0
    assert capsys.readouterr().out.strip() == 'namespace issue134-check-r202612131200, PVC probe-a, Pod writer-a'
    ns, pvc, pod = (json.loads((out / name).read_text()) for name in ('namespace.json', 'pvc.json', 'pod.json'))
    assert ns['metadata']['labels']['pod-security.kubernetes.io/enforce'] == 'restricted'
    assert pvc['spec']['storageClassName'] == 'local-path' and pvc['metadata']['namespace'] == ns['metadata']['name']
    spec = pod['spec']
    container = spec['containers'][0]
    # restricted Pod Security: non-root, no escalation, every capability dropped, RuntimeDefault seccomp
    assert spec['securityContext']['runAsNonRoot'] and spec['securityContext']['runAsUser'] == 10001
    assert spec['securityContext']['seccompProfile'] == {'type': 'RuntimeDefault'}
    assert container['securityContext'] == {'allowPrivilegeEscalation': False, 'readOnlyRootFilesystem': True,
                                            'capabilities': {'drop': ['ALL']}}
    assert 'seLinuxOptions' not in json.dumps(pod)  # the runtime picks the writer's level, as for a service Pod
    assert container['imagePullPolicy'] == 'Never' and container['image'] == lp.WRITER_IMAGE
    assert spec['volumes'] == [{'name': 'probe', 'persistentVolumeClaim': {'claimName': 'probe-a'}}]
    assert 'hostPath' not in json.dumps(pod)
    assert run('probe', 'r202612131200', 'a', str(out)) == 1  # OUTDIR must be new


@pytest.mark.parametrize('run_id, name', [('202612131200', 'a'), ('r2026', 'a'), ('r202612131200', 'ab'),
                                          ('r202612131200', 'A'), ('r202612131200', '-')])
def test_probe_refuses_other_names(tmp_path, run_id, name):
    assert run('probe', run_id, name, str(tmp_path / 'x')) == 1
