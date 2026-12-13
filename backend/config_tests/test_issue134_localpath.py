"""#134: the local-path helper fix, its checks and the cause classifier (shapes only: no SELinux here)."""
import calendar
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
            'metadata': {'name': 'local-path-config', 'namespace': 'kube-system', 'uid': 'cm-uid-1',
                         'resourceVersion': '100'}}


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
    assert [op['op'] for op in patch] == ['test', 'test', 'test', 'replace']
    assert patch[:3] == [{'op': 'test', 'path': '/metadata/uid', 'value': 'cm-uid-1'},
                         {'op': 'test', 'path': '/metadata/resourceVersion', 'value': '100'},
                         {'op': 'test', 'path': '/data', 'value': before['data']}]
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


@pytest.mark.parametrize('command', ['patch', 'rollback'])
@pytest.mark.parametrize('key', ['teardown', 'setup', 'config.json', 'resourceVersion'])
def test_a_change_to_anything_read_makes_the_patch_fail(tmp_path, command, key):
    """#134 review r1: same UID and template, but a changed script, config or resourceVersion: the API server
    must refuse the patch, for the fix and for the rollback."""
    plain = cm()
    if command == 'rollback':
        run('patch', dump(tmp_path, 'p.json', plain), str(tmp_path / 'fix.json'))
        plain = apply(plain, json.loads((tmp_path / 'fix.json').read_text()))
    assert run(command, dump(tmp_path, 'cm.json', plain), str(tmp_path / 'out.json')) == 0
    patch = json.loads((tmp_path / 'out.json').read_text())
    changed = json.loads(json.dumps(plain))
    if key == 'resourceVersion':
        changed['metadata']['resourceVersion'] = '101'
    else:
        changed['data'][key] += '\nrm -rf /'
    with pytest.raises(AssertionError, match='test op failed'):
        apply(changed, patch)
    assert apply(plain, patch)['data']['helperPod.yaml'] != plain['data']['helperPod.yaml']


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
    no_rv = cm()
    del no_rv['metadata']['resourceVersion']
    assert run('verify', dump(tmp_path, 'n.json', no_rv)) == 1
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
START = calendar.timegm((2026, 12, 13, 5, 0, 0, 0, 0, 0))
VOLID = 'dev dm-0\nino 358479063\nino 358479064\n'


def avc(when=START + 1, ino=358479063, dev='dm-0', name='probe', level='s0:c12,c345', comm='rm',
        target='s0:c235,c1007', permissive=0, source='container_t'):
    return ('type=AVC msg=audit(%d.123:4567): avc:  denied  { remove_name } for  pid=4242 comm="%s" '
            'name="%s" dev="%s" ino=%d scontext=system_u:system_r:%s:%s '
            'tcontext=system_u:object_r:container_file_t:%s tclass=dir permissive=%d\n'
            % (when, comm, name, dev, ino, source, level, target, permissive))


def helper_pod(phase='Failed', name='helper-pod-delete-pvc-d7e80ee8', exit_code=1, vol=VOL,
               started='2026-12-13T05:00:00Z', finished='2026-12-13T05:00:02Z'):
    terminated = {'exitCode': exit_code}
    terminated.update({key: value for key, value in (('startedAt', started), ('finishedAt', finished)) if value})
    return {'kind': 'Pod', 'metadata': {'name': name, 'namespace': 'kube-system', 'uid': 'helper-uid'},
            'spec': {'containers': [{'name': 'helper-pod', 'env': [{'name': 'VOL_DIR', 'value': vol}]}]},
            'status': {'phase': phase, 'containerStatuses': [{'containerID': 'containerd://c0ffee',
                                                              'state': {'terminated': terminated}}]}}


LABEL = 'system_u:system_r:container_t:s0:c12,c345'


def inspect(label=LABEL, cid='c0ffee', pod_uid='helper-uid'):
    """`k3s crictl inspect <id>` of the helper container: its ID, Pod UID label and the OCI process label."""
    return {'status': {'id': cid, 'labels': {'io.kubernetes.pod.uid': pod_uid}},
            'info': {'runtimeSpec': {'process': {'selinuxLabel': label}}}}


def cause(tmp_path, pod=None, log=LOG, avc_text=None, dirctx=DIR_CTX, volid=VOLID, crictl=None):
    return run('cause', dump(tmp_path, 'pod.json', pod or helper_pod()), dump(tmp_path, 'log.txt', log),
               dump(tmp_path, 'avc.txt', avc() if avc_text is None else avc_text), dump(tmp_path, 'dir.txt', dirctx),
               dump(tmp_path, 'volid.txt', volid), dump(tmp_path, 'inspect.json', crictl or inspect()))


def test_cause_selinux_when_everything_agrees(tmp_path, capsys):
    assert cause(tmp_path, avc_text=avc() + avc(ino=358479064, when=START + 2)) == 0
    assert capsys.readouterr().out.strip() == (
        'CAUSE: SELinux MCS. The helper ran at s0:c12,c345, the volume %s carries s0:c235,c1007; 2 denials of rm '
        'on it during the helper run.' % VOL)


@pytest.mark.parametrize('kwargs, reason', [
    (dict(pod=helper_pod(phase='Succeeded', exit_code=0)), 'did not fail'),
    (dict(pod=helper_pod(started=None)), 'no start and finish time'),
    (dict(log="rm: can't remove '%s': Read-only file system\n" % VOL), 'Permission denied'),
    (dict(log=''), 'Permission denied'),
    (dict(avc_text=''), 'no enforced AVC denial'),
    (dict(avc_text='<no matches>\n'), 'no enforced AVC denial'),
    (dict(avc_text=avc(permissive=1)), 'no enforced AVC denial'),
    (dict(avc_text=avc(comm='sh')), 'no enforced AVC denial'),
    (dict(avc_text=avc(target='s0:c1,c2')), 'no enforced AVC denial'),
    (dict(avc_text=avc(level='s0:c235,c1007')), 'no enforced AVC'),
    (dict(avc_text=avc(source='spc_t')), 'no enforced AVC denial'),
    # #134 review r1: a failed helper plus denials that belong to something else
    (dict(avc_text=avc(ino=999, name='other')), 'no enforced AVC denial'),
    (dict(avc_text=avc(dev='dm-1')), 'no enforced AVC denial'),
    (dict(avc_text=avc(when=START - 60)), 'no enforced AVC denial'),
    (dict(avc_text=avc(when=START + 600)), 'no enforced AVC denial'),
    # #134 review r2: the denial must come from this helper container's own label, and say permissive=0
    (dict(avc_text=avc(level='s0:c7,c8')), 'no enforced AVC denial'),
    (dict(avc_text=avc().replace(' permissive=0', '')), 'no enforced AVC denial'),
    (dict(avc_text=avc(), crictl=inspect(label='system_u:system_r:container_t:s0:c7,c8')), 'no enforced AVC'),
])
def test_cause_not_shown_stops(tmp_path, capsys, kwargs, reason):
    assert cause(tmp_path, **kwargs) == 1
    out = capsys.readouterr().out
    assert out.startswith('NOT SHOWN: ') and reason in out and 'report to PM' in out


@pytest.mark.parametrize('kwargs, match', [
    (dict(pod=helper_pod(name='helper-pod-create-pvc-x')), 'not a local-path delete helper'),
    (dict(pod=helper_pod(vol='relative')), 'absolute VOL_DIR'),
    (dict(dirctx='?\n'), 'not an SELinux context'),
    (dict(dirctx='system_u:object_r:container_file_t:s0\n'), 'two categories'),
    (dict(dirctx='system_u:object_r:var_lib_t:s0:c1,c2\n'), 'two categories'),
    (dict(volid='ino 1\n'), 'VOLID'),
    (dict(volid='dev dm-0\n'), 'VOLID'),
    (dict(volid='dev dm-0\nino x\n'), 'VOLID'),
    (dict(crictl=inspect(cid='other')), 'not the helper container'),
    (dict(crictl=inspect(pod_uid='other')), 'helper Pod UID'),
    (dict(crictl={'status': {'id': 'c0ffee', 'labels': {'io.kubernetes.pod.uid': 'helper-uid'}}, 'info': {}}),
     'no SELinux process label'),
    (dict(crictl=inspect(label='system_u:system_r:spc_t:s0')), 'not container_t'),
])
def test_cause_refuses_inputs_of_another_shape(tmp_path, capsys, kwargs, match):
    assert cause(tmp_path, **kwargs) == 1
    assert match in capsys.readouterr().out


def test_cause_only_counts_the_helper_label(tmp_path, capsys):
    """Denials of other containers, even on this volume and in this time, are left out; only the helper's count."""
    text = avc(level='s0:c7,c8') + avc(ino=358479064) + avc(level='s0:c9,c10', ino=358479064)
    assert cause(tmp_path, avc_text='noise line\n' + text) == 0
    assert '1 denials of rm' in capsys.readouterr().out
    ranged = 'system_u:system_r:container_t:s0-s0:c12,c345'
    assert cause(tmp_path, avc_text=avc(level='s0-s0:c12,c345'), crictl=inspect(label=ranged)) == 0


# --- gate --------------------------------------------------------------------------------------------------------

def bound_pvc(volume, uid='claim-uid', ns='m2-hosting', name='c', deleting=False):
    meta = {'uid': uid, 'namespace': ns, 'name': name}
    if deleting:
        meta['deletionTimestamp'] = 't'
    return {'kind': 'PersistentVolumeClaim', 'metadata': meta, 'spec': {'volumeName': volume}}


def gate(tmp_path, pvs=(), pvcs=(), pods=(), allowed=()):
    lists = [dump(tmp_path, name, {'kind': 'List', 'items': list(found)})
             for name, found in (('pvs.json', pvs), ('pvcs.json', pvcs), ('pods.json', pods))]
    return run('gate', *lists, *allowed)


def test_gate_passes_with_bound_claims_retain_and_approved_probes(tmp_path, capsys):
    pvs = [pv('pvc-svc'), pv('pvc-ret', 'Retain', 'Released', claim='r', uid='u-r'),
           pv('pvc-probe', phase='Released', claim='p', uid='u-p'),
           pv('other', phase='Released', provisioner='ebs.csi')]
    pods = [pod(ns='kube-system', name='helper-pod-delete-pvc-probe')]
    assert gate(tmp_path, pvs=pvs, pvcs=[bound_pvc('pvc-svc')], pods=pods,
                allowed=['pvc-probe=pv-uid-pvc-probe', 'gone=x']) == 0
    assert capsys.readouterr().out.strip() == 'GATE: no local-path delete is pending outside pvc-probe'


@pytest.mark.parametrize('kwargs, match', [
    (dict(pvs=[pv('pvc-x', phase='Released')]), 'PV pvc-x (Released'),
    (dict(pvs=[pv('pvc-x', phase='Failed')]), 'PV pvc-x (Failed'),
    (dict(pvs=[dict(pv('pvc-x'), metadata=dict(pv('pvc-x')['metadata'], deletionTimestamp='t'))],
          pvcs=[bound_pvc('pvc-x')]), 'PV pvc-x'),
    (dict(pvs=[pv('pvc-x')], pvcs=[bound_pvc('pvc-x', deleting=True)]), 'PVC m2-hosting/c being deleted'),
    (dict(pvs=[pv('pvc-x')], pvcs=[bound_pvc('pvc-x')], pods=[pod(ns='kube-system', name='helper-pod-delete-pvc-x')]),
     'helper Pod helper-pod-delete-pvc-x'),
    # #134 review r2: the lists read at different moments must agree
    (dict(pvs=[pv('pvc-x')]), 'its claim not Bound to it now'),
    (dict(pvs=[pv('pvc-x')], pvcs=[bound_pvc('pvc-x', name='other')]), 'its claim not Bound'),
    (dict(pvs=[pv('pvc-x')], pvcs=[bound_pvc('pvc-y')]), 'its claim not Bound'),
    (dict(pvs=[pv('pvc-x', phase='Available')], pvcs=[bound_pvc('pvc-x')]), 'PV pvc-x (Available'),
    # an approval is for one name with one UID
    (dict(pvs=[pv('pvc-probe', phase='Released')]), 'PV pvc-probe (Released'),
])
def test_gate_refuses_any_other_pending_or_unmatched_delete(tmp_path, capsys, kwargs, match):
    assert gate(tmp_path, allowed=['pvc-probe=another-uid'], **kwargs) == 1
    out = capsys.readouterr().out
    assert 'deletes outside the approved probes are pending' in out and match in out


@pytest.mark.parametrize('allowed', [['pvc-probe'], ['=u'], ['pvc-probe='], ['a=1', 'a=2']])
def test_gate_refuses_malformed_approvals(tmp_path, capsys, allowed):
    assert gate(tmp_path, allowed=allowed) == 1
    assert 'NAME=UID' in capsys.readouterr().out


def test_gate_needs_its_three_lists(tmp_path):
    assert run('gate', str(tmp_path / 'a')) == 2


# --- plain (rollback check) --------------------------------------------------------------------------------------

def test_plain_passes_only_without_the_fix(tmp_path, capsys):
    assert run('plain', dump(tmp_path, 'a.json', cm())) == 0
    assert 'PLAIN:' in capsys.readouterr().out
    run('patch', dump(tmp_path, 'b.json', cm()), str(tmp_path / 'p.json'))
    fixed = apply(cm(), json.loads((tmp_path / 'p.json').read_text()))
    assert run('plain', dump(tmp_path, 'c.json', fixed)) == 1
    assert 'still has the #134 fix' in capsys.readouterr().out


# --- manual: paths resolved on the node (#134 review r1) ---------------------------------------------------------

@pytest.mark.parametrize('fresh, match', [
    ([], 'does not hold this PV unchanged'),
    ([dict(pv('pvc-x', 'Retain', 'Bound'))], 'does not hold this PV unchanged'),
    ([dict(pv('pvc-x', phase='Released'), metadata=dict(pv('pvc-x')['metadata'], uid='recreated'))],
     'does not hold this PV unchanged'),
    ([pv('pvc-x', phase='Released'), pv('pvc-x', phase='Released')], 'does not hold this PV unchanged'),
])
def test_manual_needs_the_fresh_list_to_hold_the_same_pv(tmp_path, capsys, fresh, match):
    """#134 review r2: the single read said Released/Delete, the list read after it must say the same of the same
    UID, claim, path, phase and policy; else F3 stops before rm."""
    target = pv('pvc-x', phase='Released')
    lists = [dump(tmp_path, name, {'kind': 'List', 'items': found})
             for name, found in (('pvs.json', fresh), ('pvcs.json', []), ('pods.json', []))]
    assert run('manual', dump(tmp_path, 'pv.json', target), *lists, ROOT) == 1
    assert match in capsys.readouterr().out


def test_manual_compares_resolved_paths(tmp_path, capsys):
    root = tmp_path / 'storage'
    (root / 'pvc-claim-uid_m2-hosting_c').mkdir(parents=True)
    (tmp_path / 'link').symlink_to(root / 'pvc-claim-uid_m2-hosting_c')
    target = pv('pvc-x', phase='Released', path=str(root / 'pvc-claim-uid_m2-hosting_c'))
    assert manual(tmp_path, target, root=str(root)) == 0
    capsys.readouterr()
    assert manual(tmp_path, target, root=str(root), pods=[pod(host=str(tmp_path / 'link'))]) == 1
    assert 'hostPath overlapping' in capsys.readouterr().out
    assert manual(tmp_path, target, root=str(root), pvs=[pv('pvc-z', path=str(tmp_path / 'link'))]) == 1
    assert 'PV pvc-z uses a path' in capsys.readouterr().out


def test_manual_refuses_a_directory_reached_through_a_symlink(tmp_path, capsys):
    real = tmp_path / 'real'
    (real / 'pvc-claim-uid_m2-hosting_c').mkdir(parents=True)
    (tmp_path / 'storage').symlink_to(real)
    target = pv('pvc-x', phase='Released', path=str(tmp_path / 'storage' / 'pvc-claim-uid_m2-hosting_c'))
    assert manual(tmp_path, target, root=str(tmp_path / 'storage')) == 1
    assert 'not canonical' in capsys.readouterr().out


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


# --- #134 review r3 ----------------------------------------------------------------------------------------------

def test_cause_not_shown_when_the_helper_level_already_dominates(tmp_path, capsys):
    """A helper at s0:c0.c1023 (what C gives) already holds both volume categories: MCS cannot have denied it."""
    wide = 'system_u:system_r:container_t:s0:c0.c1023'
    assert cause(tmp_path, avc_text=avc(level='s0:c0.c1023'), crictl=inspect(label=wide)) == 1
    assert 'already dominates the volume level' in capsys.readouterr().out
    both = 'system_u:system_r:container_t:s0:c235,c1007,c9'
    assert cause(tmp_path, avc_text=avc(level='s0:c235,c1007,c9'), crictl=inspect(label=both)) == 1


@pytest.mark.parametrize('level, cats', [('s0', set()), ('s0:c1,c5', {1, 5}), ('s0:c0.c3', {0, 1, 2, 3}),
                                         ('s0-s0:c3,c4', {3, 4}), ('s0:c1,c3.c4', {1, 3, 4})])
def test_categories(level, cats):
    assert lp.categories(level) == cats


@pytest.mark.parametrize('level', ['s1:c1', 's0:c5.c1', 's0:c1024', 's0:x1'])
def test_categories_refuse_malformed(level):
    with pytest.raises(lp.Refused):
        lp.categories(level)


def test_root_reads_plain_and_fixed(tmp_path, capsys):
    assert run('root', dump(tmp_path, 'a.json', cm())) == 0
    assert capsys.readouterr().out.strip() == 'local-path root: %s (helperPod.yaml plain)' % ROOT
    run('patch', dump(tmp_path, 'b.json', cm()), str(tmp_path / 'p.json'))
    fixed = apply(cm(), json.loads((tmp_path / 'p.json').read_text()))
    assert run('root', dump(tmp_path, 'c.json', fixed)) == 0
    assert capsys.readouterr().out.strip().endswith('(helperPod.yaml fixed)')
    assert run('root', dump(tmp_path, 'd.json', cm(teardown='rm -rf /'))) == 1


DIR = ROOT + '/pvc-claim-uid_m2-hosting_c'
ROOT_MOUNTS = ('1 0 252:0 / / rw shared:1 - xfs /dev/mapper/ocivolume-root rw\n'
               '40 1 8:1 / /boot rw shared:5 - xfs /dev/sda1 rw\n'
               '60 1 0:50 / /run/user/0 rw - tmpfs tmpfs rw\n')
ST_DEV = str((252 << 8) | 0)  # makedev(252, 0)


def mounts(tmp_path, extra='', directory=DIR, st_dev=ST_DEV, base=ROOT_MOUNTS):
    return run('mounts', dump(tmp_path, 'mountinfo.txt', base + extra), directory, st_dev)


def test_mounts_pass_without_anything_of_the_directory(tmp_path, capsys):
    # kubelet's bind of another local-path PV on the same filesystem is a separate tree
    other = '70 1 252:0 %s/pvc-other_ns_d /var/lib/kubelet/pods/u/volumes/v rw - xfs /dev/x rw\n' % ROOT
    assert mounts(tmp_path, other) == 0
    assert capsys.readouterr().out.strip() == 'MOUNTS: nothing at, under or of %s' % DIR


@pytest.mark.parametrize('extra', [
    # review r4 (1): ROOT bound elsewhere, a Pod hostPath could use /mnt/fixture-view/<PV dir>
    '70 1 252:0 %s /mnt/fixture-view rw - xfs /dev/mapper/ocivolume-root rw\n' % ROOT,
    # an ancestor bound elsewhere (accepted in r3, refused now: PM 12-13, stop when unsure)
    '70 1 252:0 /var/lib /mnt/varlib rw - xfs /dev/mapper/ocivolume-root rw\n',
    # the whole filesystem mounted a second time
    '70 1 252:0 / /mnt/again rw - xfs /dev/mapper/ocivolume-root rw\n',
])
def test_mounts_refuse_a_directory_holding_it_shown_elsewhere(tmp_path, capsys, extra):
    assert mounts(tmp_path, extra) == 1
    assert 'a directory holding it is mounted elsewhere' in capsys.readouterr().out


def test_mounts_refuse_hidden_or_stacked_mounts(tmp_path, capsys):
    """review r4 (2): a deeper mount covered by a later mount above it is not what serves DIR any more."""
    var = '80 1 253:3 / /var rw - xfs /dev/mapper/var rw\n'
    deep = '85 80 253:3 /lib/rancher /var/lib/rancher rw - xfs /dev/mapper/var rw\n'
    st_dev = str((253 << 8) | 3)
    assert mounts(tmp_path, var + deep, st_dev=st_dev) == 1  # /lib/rancher bound over itself shows it twice
    capsys.readouterr()
    cover = '95 80 252:0 / /var rw - xfs /dev/x rw\n'
    bind = '96 1 253:3 /lib/rancher/k3s/storage/pvc-claim-uid_m2-hosting_c /mnt/v rw - xfs /dev/mapper/var rw\n'
    assert mounts(tmp_path, var + deep.replace('/lib/rancher /var', '/z /var') + cover + bind, st_dev=st_dev) == 1
    assert 'is stacked on or hidden by /var' in capsys.readouterr().out
    stacked = '81 80 253:3 / /var rw - xfs /dev/mapper/var rw\n'
    assert mounts(tmp_path, var + stacked, st_dev=st_dev) == 1
    assert 'stacked on or hidden by /var' in capsys.readouterr().out


@pytest.mark.parametrize('extra, match', [
    ('1 0 8:1 / /boot rw - xfs /dev/sda1 rw\n', 'repeats a mount ID'),
    ('x 1 8:1 / /boot rw - xfs /dev/sda1 rw\n', 'malformed'),
    ('70 1 8-1 / /boot rw - xfs /dev/sda1 rw\n', 'malformed'),
])
def test_mounts_refuse_malformed_ids(tmp_path, capsys, extra, match):
    assert mounts(tmp_path, extra) == 1
    assert match in capsys.readouterr().out


@pytest.mark.parametrize('extra, match', [
    ('70 1 252:0 / %s rw - xfs /dev/x rw\n' % DIR, 'mounted at or under'),
    ('70 1 0:60 / %s/sub rw - tmpfs tmpfs rw\n' % DIR, 'mounted at or under'),
    # review r3: the directory bound to another place (kubelet's view of a local volume is such a bind)
    ('70 1 252:0 %s /mnt/fixture-view rw - xfs /dev/mapper/ocivolume-root rw\n' % DIR, 'mounted elsewhere'),
    ('70 1 252:0 %s/data /var/lib/kubelet/pods/u/volumes/v rw - xfs /dev/mapper/ocivolume-root rw\n' % DIR,
     'mounted elsewhere'),
    ('70 1 252:0 %s /mnt/with\\040space rw - xfs /dev/mapper/ocivolume-root rw\n' % DIR, 'mnt/with space'),
])
def test_mounts_refuse_mounts_at_under_or_of_the_directory(tmp_path, capsys, extra, match):
    assert mounts(tmp_path, extra) == 1
    assert match in capsys.readouterr().out


def test_mounts_find_the_place_inside_a_separate_filesystem(tmp_path, capsys):
    """/var on its own device: DIR sits at /lib/rancher/... inside it; a bind of that place is found."""
    var = '80 1 253:3 / /var rw - xfs /dev/mapper/var rw\n'
    st_dev = str((253 << 8) | 3)
    assert mounts(tmp_path, var, st_dev=st_dev) == 0
    capsys.readouterr()
    bind = '81 1 253:3 /lib/rancher/k3s/storage/pvc-claim-uid_m2-hosting_c /mnt/v rw - xfs /dev/mapper/var rw\n'
    assert mounts(tmp_path, var + bind, st_dev=st_dev) == 1
    assert 'mounted elsewhere: /mnt/v' in capsys.readouterr().out
    other_dev = '82 1 252:0 /lib/rancher/k3s/storage/pvc-claim-uid_m2-hosting_c /mnt/w rw - xfs /dev/x rw\n'
    assert mounts(tmp_path, var + other_dev, st_dev=st_dev) == 0  # the same path on another device is another tree


@pytest.mark.parametrize('kwargs, match', [
    (dict(st_dev=str((253 << 8) | 3)), 'not on its device 253:3'),
    (dict(st_dev='x'), 'decimal device'),
    (dict(directory='relative'), 'normalized absolute'),
    (dict(base='garbage\n'), 'malformed'),
])
def test_mounts_refuse_unclear_inputs(tmp_path, capsys, kwargs, match):
    assert mounts(tmp_path, **kwargs) == 1
    assert match in capsys.readouterr().out


# --- #134 review r5: a new provisioner instance on the template --------------------------------------------------

def prov_pod(uid='new-uid', name='local-path-provisioner-6d5f-x', phase='Running', ready='True', deleting=False,
             running=True, containers=1, label='local-path-provisioner', namespace='kube-system'):
    meta = {'name': name, 'namespace': namespace, 'uid': uid, 'labels': {'app': label}}
    if deleting:
        meta['deletionTimestamp'] = '2026-12-13T05:00:00Z'
    status = {'phase': phase, 'conditions': [{'type': 'Ready', 'status': ready}],
              'containerStatuses': [{'name': 'local-path-provisioner', 'ready': ready == 'True',
                                     'state': {'running': {}} if running else {'waiting': {}}}] * containers}
    return {'kind': 'Pod', 'metadata': meta, 'status': status}


def fixed_cm():
    return apply(cm(), lp.json_patch(cm(), cm()['data'], '\nspec:\n', '\nspec:\n' + lp.SECURITY))


def fresh(tmp_path, want='plain', before=None, after=None, cm_before=None, cm_after=None):
    before = [prov_pod(uid='old-uid', name='local-path-provisioner-6d5f-o')] if before is None else before
    after = [prov_pod()] if after is None else after
    start = cm() if want == 'plain' else fixed_cm()
    return run('fresh', want, dump(tmp_path, 'cm1.json', cm_before or start),
               dump(tmp_path, 'p1.json', {'kind': 'List', 'items': before}),
               dump(tmp_path, 'p2.json', {'kind': 'List', 'items': after}),
               dump(tmp_path, 'cm2.json', cm_after or start))


@pytest.mark.parametrize('want', ['plain', 'fixed'])
def test_fresh_passes_on_a_new_ready_pod(tmp_path, capsys, want):
    assert fresh(tmp_path, want) == 0
    assert capsys.readouterr().out.strip() == ('FRESH: provisioner Pod local-path-provisioner-6d5f-x (new-uid) '
                                               'started after the restart, on the %s helperPod.yaml' % want)


@pytest.mark.parametrize('kwargs, match', [
    # review r5: the restart failed and the old instance is still the one running
    (dict(after=[prov_pod(uid='old-uid')]), 'already running before the restart'),
    (dict(after=[prov_pod(uid='old-uid', deleting=True), prov_pod()]), 'not exactly one'),
    (dict(after=[]), 'not exactly one'),
    (dict(after=[prov_pod(ready='False')]), 'not running and ready'),
    (dict(after=[prov_pod(phase='Pending')]), 'not running and ready'),
    (dict(after=[prov_pod(running=False)]), 'not running and ready'),
    (dict(after=[prov_pod(deleting=True)]), 'not running and ready'),
    (dict(after=[prov_pod(containers=2)]), 'not running and ready'),
    (dict(after=[prov_pod(label='other')]), 'not a kube-system provisioner Pod'),
    (dict(after=[prov_pod(namespace='default')]), 'not a kube-system provisioner Pod'),
    (dict(cm_after=fixed_cm()), 'is fixed, not plain'),
    (dict(cm_before=fixed_cm()), 'is fixed, not plain'),
    (dict(cm_after=dict(cm(), metadata=dict(cm()['metadata'], resourceVersion='101'))), 'changed around the restart'),
])
def test_fresh_refuses(tmp_path, capsys, kwargs, match):
    assert fresh(tmp_path, **kwargs) == 1
    assert match in capsys.readouterr().out


def test_fresh_refuses_another_state_word(tmp_path):
    assert fresh(tmp_path, want='plain') == 0
    assert run('fresh', 'off', *(str(tmp_path / n) for n in ('cm1.json', 'p1.json', 'p2.json', 'cm2.json'))) == 2
