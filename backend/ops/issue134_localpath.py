"""#134: local-path cleanup of Delete PVs on an SELinux-enforcing node (read/emit only; no cluster access).

    python3 -I -B backend/ops/issue134_localpath.py inventory PVS_JSON              # local-path PVs, read only
    python3 -I -B backend/ops/issue134_localpath.py patch CONFIGMAP_JSON OUT_JSON   # the fix, as a JSON patch
    python3 -I -B backend/ops/issue134_localpath.py verify CONFIGMAP_JSON           # is the fix live?
    python3 -I -B backend/ops/issue134_localpath.py rollback CONFIGMAP_JSON OUT_JSON
    python3 -I -B backend/ops/issue134_localpath.py cause POD LOG AVC DIR_CONTEXT VOLID INSPECT
    python3 -I -B backend/ops/issue134_localpath.py gate PVS PVCS PODS [NAME=UID ...]  # nothing else pending
    python3 -I -B backend/ops/issue134_localpath.py plain CONFIGMAP_JSON            # rolled back?
    python3 -I -B backend/ops/issue134_localpath.py root CONFIGMAP_JSON             # F's root, plain or fixed
    python3 -I -B backend/ops/issue134_localpath.py fresh plain|fixed CM PODS PODS CM  # new provisioner on it
    python3 -I -B backend/ops/issue134_localpath.py mounts MOUNTINFO DIR ST_DEV     # F: no mount at/under/of DIR
    python3 -I -B backend/ops/issue134_localpath.py manual PV PVS PVCS PODS ROOT     # the manual path's checks
    python3 -I -B backend/ops/issue134_localpath.py probe RUN NAME OUTDIR            # disposable check objects

Why (infra/k3s/LOCAL-PATH-SELINUX.md): k3s's local-path StorageClass makes `local` PVs. On an SELinux-enforcing
node the runtime relabels such a volume, on every read-write mount, to the mounting Pod's MCS level
(container_file_t:s0:cX,cY). The provisioner's delete helper is another Pod with another random level; it mounts
the local-path root as a hostPath (never relabelled) and runs `rm -rf "${VOL_DIR}"`, which MCS denies. The Pod
fails, the provisioner only waits for Succeeded, and after 120 s it reports "create process timeout".

The fix gives the helper Pod the SELinux level s0:c0.c1023: it stays container_t, so the type rules are unchanged,
but its categories dominate every container_file_t:s0:cX,cY, so `rm` is allowed. Nothing else changes: no
privileged mode, no capability, no other type, the same hostPath (the local-path root) and the same scripts. Only
the `helperPod.yaml` key of ConfigMap kube-system/local-path-config changes, through a JSON patch that first tests
the ConfigMap's UID and the key's current text, so a concurrent change makes kubectl refuse.

Every input must have exactly the shape written below, else rc 1 with REFUSED: the step stops and is reported.
rc 0 = pass, 1 = refused (or cause not shown), 2 = usage or unreadable input. Standard library only, Python 3.9.
"""
import calendar
import json
import os
import posixpath
import re
import sys
import time

NAMESPACE, NAME = 'kube-system', 'local-path-config'
LEVEL = 's0:c0.c1023'
SECURITY = '  securityContext:\n    seLinuxOptions:\n      level: "%s"\n' % LEVEL
# k3s v1.36.4+k3s1 manifests/local-storage.yaml, with %{SYSTEM_DEFAULT_REGISTRY}% empty or a registry prefix.
HELPER = (r'apiVersion: v1\nkind: Pod\nmetadata:\n  name: helper-pod\nspec:\n%s  containers:\n  - name: helper-pod\n'
          r'    image: "?[A-Za-z0-9./:_@-]*rancher/mirrored-library-busybox:[0-9.]+"?\n'
          r'    imagePullPolicy: IfNotPresent')
PLAIN = re.compile(HELPER % '')
FIXED = re.compile(HELPER % re.escape(SECURITY))
SETUP = '#!/bin/sh\nset -eu\nmkdir -m 0777 -p "${VOL_DIR}"\nchmod 700 "${VOL_DIR}/.."'
TEARDOWN = '#!/bin/sh\nset -eu\nrm -rf "${VOL_DIR}"'
PROVISIONER = 'rancher.io/local-path'
CONTEXT = re.compile(r'([a-z][a-z0-9_]*_u):([a-z][a-z0-9_]*_r):([a-z][a-z0-9_]*_t):'
                     r'(s0(?::c[0-9]+(?:[.,]c[0-9]+)*)?(?:-s0(?::c[0-9]+(?:[.,]c[0-9]+)*)?)?)')
VOLUME_LEVEL = re.compile(r's0:c(0|[1-9][0-9]{0,3}),c(0|[1-9][0-9]{0,3})')
AUDIT_TIME = re.compile(r'msg=audit\(([0-9]+)(?:\.[0-9]+)?:[0-9]+\)')
AVC_DEV = re.compile(r'\bdev="([^"]*)"')
AVC_INO = re.compile(r'\bino=([0-9]+)\b')
SLACK = 2  # seconds around the helper container's run: kubelet times are whole seconds
AVC = re.compile(r'avc:\s+denied\s+\{[^}]*\}\s+for\s.*?\bcomm="([^"]*)".*?\bscontext=(\S+)\s+tcontext=(\S+)\s+'
                 r'tclass=(\S+)\s+permissive=([01])\b')


class Refused(Exception):
    pass


def norm(text):
    """Text with trailing spaces on each line and trailing empty lines dropped: YAML block scalars may keep them."""
    return '\n'.join(line.rstrip() for line in text.split('\n')).rstrip('\n')


def load(path):
    with open(path, encoding='utf-8') as stream:
        return json.load(stream)


def configmap(doc):
    """The ConfigMap's data after every check of its shape; returns (data, local-path root)."""
    meta = doc.get('metadata') or {}
    if doc.get('kind') != 'ConfigMap' or meta.get('namespace') != NAMESPACE or meta.get('name') != NAME:
        raise Refused('not ConfigMap %s/%s' % (NAMESPACE, NAME))
    if not all(isinstance(meta.get(key), str) and meta[key] for key in ('uid', 'resourceVersion')):
        raise Refused('the ConfigMap has no UID or resourceVersion')
    data = doc.get('data')
    if not isinstance(data, dict) or set(data) != {'config.json', 'setup', 'teardown', 'helperPod.yaml'}:
        raise Refused('the ConfigMap keys are not exactly config.json, setup, teardown, helperPod.yaml')
    if not all(isinstance(value, str) for value in data.values()):
        raise Refused('a ConfigMap value is not text')
    if norm(data['setup']) != SETUP or norm(data['teardown']) != TEARDOWN:
        raise Refused('setup or teardown is not the k3s default; the helper would run other commands with the '
                      'wider level')
    try:
        config = json.loads(data['config.json'])
    except ValueError:
        raise Refused('config.json is not JSON') from None
    paths = config.get('nodePathMap') if isinstance(config, dict) and set(config) == {'nodePathMap'} else None
    if not (isinstance(paths, list) and len(paths) == 1 and isinstance(paths[0], dict)
            and paths[0].get('node') == 'DEFAULT_PATH_FOR_NON_LISTED_NODES'
            and isinstance(paths[0].get('paths'), list) and len(paths[0]['paths']) == 1):
        raise Refused('config.json is not one default node path map with one path')
    root = paths[0]['paths'][0]
    if not isinstance(root, str) or not root.startswith('/') or posixpath.normpath(root) != root or root == '/':
        raise Refused('the local-path root is not a normalized absolute path')
    return data, root


def state(data):
    helper = norm(data['helperPod.yaml'])
    if FIXED.fullmatch(helper):
        return 'fixed'
    if PLAIN.fullmatch(helper):
        return 'plain'
    raise Refused('helperPod.yaml is neither the k3s default nor the #134 fix')


def json_patch(doc, data, old, new):
    """Applies only to the ConfigMap exactly as read and checked (#134 review r1): same UID, same resourceVersion
    and the same data, every key, so a changed setup, teardown or config.json makes the API server refuse."""
    return [{'op': 'test', 'path': '/metadata/uid', 'value': doc['metadata']['uid']},
            {'op': 'test', 'path': '/metadata/resourceVersion', 'value': doc['metadata']['resourceVersion']},
            {'op': 'test', 'path': '/data', 'value': data},
            {'op': 'replace', 'path': '/data/helperPod.yaml', 'value': data['helperPod.yaml'].replace(old, new, 1)}]


def write(path, value):
    with open(path, 'x', encoding='utf-8') as stream:
        json.dump(value, stream, indent=1)
        stream.write('\n')


def cmd_patch(cm_path, out):
    doc = load(cm_path)
    data, root = configmap(doc)
    print('local-path root: %s' % root)
    if state(data) == 'fixed':
        print('ALREADY FIXED: helperPod.yaml has level %s; no patch written' % LEVEL)
        return 0
    if data['helperPod.yaml'].count('\nspec:\n') != 1:
        raise Refused('helperPod.yaml has not exactly one spec line')
    patch = json_patch(doc, data, '\nspec:\n', '\nspec:\n' + SECURITY)
    if not FIXED.fullmatch(norm(patch[-1]['value'])):
        raise Refused('the patched helperPod.yaml would not be the #134 fix')
    write(out, patch)
    print('PATCH WRITTEN: helperPod.yaml gets pod securityContext.seLinuxOptions.level %s' % LEVEL)
    return 0


def cmd_rollback(cm_path, out):
    doc = load(cm_path)
    data, root = configmap(doc)
    print('local-path root: %s' % root)
    if state(data) == 'plain':
        print('ALREADY PLAIN: helperPod.yaml is the k3s default; no patch written')
        return 0
    if data['helperPod.yaml'].count('\nspec:\n' + SECURITY) != 1:
        raise Refused('the #134 block is not in helperPod.yaml exactly as written')
    patch = json_patch(doc, data, '\nspec:\n' + SECURITY, '\nspec:\n')
    if not PLAIN.fullmatch(norm(patch[-1]['value'])):
        raise Refused('the rolled-back helperPod.yaml would not be the k3s default')
    write(out, patch)
    print('PATCH WRITTEN: helperPod.yaml back to the k3s default')
    return 0


def cmd_verify(cm_path):
    data, root = configmap(load(cm_path))
    print('local-path root: %s' % root)
    if state(data) != 'fixed':
        raise Refused('helperPod.yaml is the k3s default: the #134 fix is not live')
    print('FIXED: helperPod.yaml has level %s; setup and teardown are the k3s defaults' % LEVEL)
    return 0


def cmd_root(cm_path):
    """The local-path root for F, from a ConfigMap checked in full and found either plain or fixed (#134 review r3):
    F runs with or without C."""
    data, root = configmap(load(cm_path))
    print('local-path root: %s (helperPod.yaml %s)' % (root, state(data)))
    return 0


def cmd_plain(cm_path):
    data, root = configmap(load(cm_path))
    print('local-path root: %s' % root)
    if state(data) != 'plain':
        raise Refused('helperPod.yaml still has the #134 fix')
    print('PLAIN: helperPod.yaml is the k3s default; setup and teardown are the k3s defaults')
    return 0


PROVISIONER_LABEL = ('app', 'local-path-provisioner')


def provisioner_pods(path):
    pods = items(path, 'Pod')
    for pod in pods:
        meta = pod.get('metadata') or {}
        if meta.get('namespace') != NAMESPACE or (meta.get('labels') or {}).get(PROVISIONER_LABEL[0]) \
                != PROVISIONER_LABEL[1] or not meta.get('uid'):
            raise Refused('%s holds a Pod that is not a %s provisioner Pod' % (path, NAMESPACE))
    return pods


def cmd_fresh(want, cm_before, pods_before, pods_after, cm_after):
    """C5 and rollback 3 (#134 review r5): v0.0.37 as k3s ships it has no CONFIG_MOUNT_PATH, so the provisioner
    reads helperPod.yaml from the API when it starts and never again. The new template is live only in a
    provisioner Pod started after it was written. FRESH needs:
    - both ConfigMap reads (CM_BEFORE before PODS_BEFORE, CM_AFTER after PODS_AFTER) in state WANT, with the same
      UID and resourceVersion, so it did not change around the restart;
    - PODS_AFTER: exactly one provisioner Pod, not deleting, Running and Ready with its one container running, and
      not one of PODS_BEFORE (read after CM_BEFORE), so it started on that template; no Pod of PODS_BEFORE is left."""
    if want not in ('plain', 'fixed'):
        raise ValueError('WANT is plain or fixed')
    docs = [load(cm_before), load(cm_after)]
    for doc in docs:
        data, _ = configmap(doc)
        if state(data) != want:
            raise Refused('a ConfigMap read is %s, not %s' % (state(data), want))
    if len({(doc['metadata']['uid'], doc['metadata']['resourceVersion']) for doc in docs}) != 1:
        raise Refused('the ConfigMap changed around the restart; read and restart again')
    before = {pod['metadata']['uid'] for pod in provisioner_pods(pods_before)}
    after = provisioner_pods(pods_after)
    if len(after) != 1:
        raise Refused('%d provisioner Pods, not exactly one; read again after the rollout' % len(after))
    pod = after[0]
    meta, status = pod['metadata'], pod.get('status') or {}
    if meta['uid'] in before:
        raise Refused('provisioner Pod %s was already running before the restart' % meta.get('name'))
    ready = [c for c in status.get('conditions') or [] if c.get('type') == 'Ready']
    containers = status.get('containerStatuses') or []
    if meta.get('deletionTimestamp') or status.get('phase') != 'Running' or len(ready) != 1 \
            or ready[0].get('status') != 'True' or len(containers) != 1 or containers[0].get('ready') is not True \
            or 'running' not in (containers[0].get('state') or {}):
        raise Refused('provisioner Pod %s is not running and ready; read again' % meta.get('name'))
    print('FRESH: provisioner Pod %s (%s) started after the restart, on the %s helperPod.yaml'
          % (meta.get('name'), meta['uid'], want))
    return 0


def local_path_pv(pv):
    annotations = (pv.get('metadata') or {}).get('annotations') or {}
    return annotations.get('pv.kubernetes.io/provisioned-by') == PROVISIONER


def pv_path(spec):
    sources = [key for key in ('local', 'hostPath') if spec.get(key)]
    if len(sources) != 1 or not isinstance(spec[sources[0]].get('path'), str):
        return None
    return spec[sources[0]]['path']


def cmd_inventory(pvs_path):
    doc = load(pvs_path)
    if doc.get('kind') != 'List' or not isinstance(doc.get('items'), list):
        raise Refused('not a PV list (kubectl get pv -o json)')
    found = [pv for pv in doc['items'] if local_path_pv(pv)]
    deletes = 0
    for pv in sorted(found, key=lambda pv: pv['metadata']['name']):
        spec, claim = pv.get('spec') or {}, (pv.get('spec') or {}).get('claimRef') or {}
        policy = spec.get('persistentVolumeReclaimPolicy')
        deletes += policy == 'Delete'
        print('%s %s %s %s/%s class=%s path=%s' % (
            pv['metadata']['name'], policy, (pv.get('status') or {}).get('phase'), claim.get('namespace', '-'),
            claim.get('name', '-'), spec.get('storageClassName'), pv_path(spec)))
    print('local-path PVs: %d, of them Delete: %d (only these ever run the delete helper)' % (len(found), deletes))
    return 0


def level_of(context):
    match = CONTEXT.fullmatch(context.strip())
    if not match:
        raise Refused('%r is not an SELinux context' % context.strip())
    return match.group(3), match.group(4)


def categories(level):
    """The category set of an MCS level's high part: s0:c1,c5 / s0:c0.c1023 / s0-s0:c3,c4."""
    high = level.split('-')[-1]
    sensitivity, _, cats = high.partition(':')
    if sensitivity != 's0':
        raise Refused('level %r is not at sensitivity s0' % level)
    found = set()
    for part in cats.split(',') if cats else []:
        low, _, top = part.partition('.')
        if not re.fullmatch(r'c[0-9]+', low) or (top and not re.fullmatch(r'c[0-9]+', top)):
            raise Refused('level %r has malformed categories' % level)
        first, last = int(low[1:]), int(top[1:]) if top else int(low[1:])
        if last < first or last > 1023:
            raise Refused('level %r has malformed categories' % level)
        found.update(range(first, last + 1))
    return found


def rfc3339(value):
    if not isinstance(value, str):
        return None
    try:
        return calendar.timegm(time.strptime(value, '%Y-%m-%dT%H:%M:%SZ'))
    except ValueError:
        return None


def helper_label(pod, inspect):
    """The SELinux label containerd gave the helper's container (#134 review r2), from `k3s crictl inspect
    <container ID>` (INSPECT), which must be that Pod's one container: the same container ID and Pod UID."""
    statuses = (pod.get('status') or {}).get('containerStatuses') or []
    container_id = statuses[0].get('containerID') if len(statuses) == 1 else None
    if not isinstance(container_id, str) or not container_id.startswith('containerd://'):
        raise Refused('the helper Pod has no containerd container ID')
    status, info = inspect.get('status') or {}, inspect.get('info') or {}
    if status.get('id') != container_id[len('containerd://'):]:
        raise Refused('INSPECT is not the helper container %s' % container_id)
    if (status.get('labels') or {}).get('io.kubernetes.pod.uid') != (pod.get('metadata') or {}).get('uid'):
        raise Refused('INSPECT does not belong to the helper Pod UID')
    label = ((info.get('runtimeSpec') or {}).get('process') or {}).get('selinuxLabel')
    if not isinstance(label, str) or not CONTEXT.fullmatch(label):
        raise Refused('INSPECT has no SELinux process label for the container')
    return label


def cmd_cause(pod_path, log_path, avc_path, dir_path, volid_path, inspect_path):
    """CAUSE only when this helper run is tied to denials of this volume (#134 review r1):
    - the helper Pod failed, and its container's start and finish times are known;
    - its log has "rm: ... Permission denied" on VOL_DIR;
    - the directory is container_file_t with two categories (DIR_CONTEXT);
    - the audit log has AVC denials of `rm` that say permissive=0 (a record without it is not counted), whose
      source context is exactly the label containerd gave this helper container (INSPECT, #134 review r2), a
      container_t level other than the volume's, on exactly the volume's level, timed within the container's run
      (+-SLACK s), on the volume's filesystem (VOLID `dev <name>`, the name the audit record gives) and on an
      inode of the volume or below it (VOLID `ino <n>` lines).
    Anything less is NOT SHOWN: stop and tell PM (#134)."""
    pod = load(pod_path)
    meta, spec = pod.get('metadata') or {}, pod.get('spec') or {}
    if pod.get('kind') != 'Pod' or meta.get('namespace') != NAMESPACE \
            or not str(meta.get('name', '')).startswith('helper-pod-delete-'):
        raise Refused('not a local-path delete helper Pod in %s' % NAMESPACE)
    containers = spec.get('containers') or []
    env = {item.get('name'): item.get('value') for item in (containers[0].get('env') or [])} if containers else {}
    vol_dir = env.get('VOL_DIR')
    if len(containers) != 1 or not isinstance(vol_dir, str) or not vol_dir.startswith('/'):
        raise Refused('the helper Pod has not one container with an absolute VOL_DIR')
    with open(volid_path, encoding='utf-8') as stream:
        volid = [line.split(' ', 1) for line in stream.read().splitlines()]
    if not volid or volid[0][0] != 'dev' or len(volid[0]) != 2 or not volid[0][1] \
            or len(volid) < 2 or any(len(item) != 2 or item[0] != 'ino' or not item[1].isdigit()
                                     for item in volid[1:]):
        raise Refused('VOLID is not one "dev <name>" line followed by "ino <n>" lines')
    dev_name, inodes = volid[0][1], {int(item[1]) for item in volid[1:]}
    label = helper_label(pod, load(inspect_path))
    if level_of(label)[0] != 'container_t':
        raise Refused('the helper container label %s is not container_t' % label)
    helper_cats = categories(level_of(label)[1])
    status = pod.get('status') or {}
    statuses = status.get('containerStatuses') or []
    terminated = ((statuses[0].get('state') or {}).get('terminated') or {}) if len(statuses) == 1 else {}
    started, finished = rfc3339(terminated.get('startedAt')), rfc3339(terminated.get('finishedAt'))
    reasons = []
    if status.get('phase') != 'Failed' and terminated.get('exitCode') in (None, 0):
        reasons.append('the helper Pod did not fail (phase %s)' % status.get('phase'))
    if started is None or finished is None or finished < started:
        reasons.append('the helper container has no start and finish time')
    with open(log_path, encoding='utf-8', errors='replace') as stream:
        log = stream.read().splitlines()
    if not any(line.startswith('rm: ') and 'Permission denied' in line and posixpath.basename(vol_dir) in line
               for line in log):
        reasons.append('the helper log has no "rm: ... Permission denied" on the volume')
    with open(dir_path, encoding='utf-8') as stream:
        dir_type, dir_level = level_of(stream.read())
    if dir_type != 'container_file_t' or not VOLUME_LEVEL.fullmatch(dir_level):
        raise Refused('the volume directory is %s:%s, not container_file_t with two categories' % (dir_type,
                                                                                                    dir_level))
    helper_levels, tied = set(), 0
    with open(avc_path, encoding='utf-8', errors='replace') as stream:
        for line in stream:
            match, when = AVC.search(line), AUDIT_TIME.search(line)
            dev, ino = AVC_DEV.search(line), AVC_INO.search(line)
            if not match or not when or not dev or not ino or match.group(1) != 'rm' or match.group(5) != '0':
                continue
            if match.group(2) != label:
                continue
            if started is None or finished is None \
                    or not started - SLACK <= int(when.group(1)) <= finished + SLACK:
                continue
            if dev.group(1) != dev_name or int(ino.group(1)) not in inodes:
                continue
            (s_type, s_level), (t_type, t_level) = level_of(match.group(2)), level_of(match.group(3))
            if s_type == 'container_t' and t_type == 'container_file_t' and t_level == dir_level \
                    and s_level != dir_level:
                helper_levels.add(s_level)
                tied += 1
    if categories(dir_level) <= helper_cats:
        reasons.append('the helper level %s already dominates the volume level %s, so MCS cannot be what denied it'
                       % (level_of(label)[1], dir_level))
    if not helper_levels:
        reasons.append('no enforced AVC denial of rm from container_t on level %s, in the helper run, on the '
                       'volume' % dir_level)
    elif len(helper_levels) != 1:
        reasons.append('the tied denials come from %d levels, not one helper' % len(helper_levels))
    if reasons:
        print('NOT SHOWN: %s. Stop and report to PM (#134): the cause is not shown to be SELinux.'
              % '; '.join(reasons))
        return 1
    print('CAUSE: SELinux MCS. The helper ran at %s, the volume %s carries %s; %d denials of rm on it during '
          'the helper run.' % (helper_levels.pop(), vol_dir, dir_level, tied))
    return 0


def approvals(allowed):
    """ALLOWED as NAME=UID pairs: an approval holds only for that PV name with that UID (#134 review r2)."""
    pairs = {}
    for item in allowed:
        name, sep, uid = item.partition('=')
        if not sep or not name or not uid or name in pairs:
            raise Refused('an approved PV must be given once as NAME=UID')
        pairs[name] = uid
    return pairs


def cmd_gate(pvs_path, pvcs_path, pods_path, *allowed):
    """Right before the fix goes live or is taken back (C3, C5, rollback; #134 review r1, r2): a restarted or
    reloaded provisioner queues every PV again and acts on each Released Delete one. So nothing may be pending
    outside the approved probe PVs (ALLOWED, NAME=UID):
    - every other local-path Delete PV must be Bound, and its claimRef (UID, namespace, name) must match a PVC in
      the PVC list that is bound to it (volumeName) and not being deleted. Lists read at different moments that
      do not agree (a PVC gone while the PV still looked Bound) therefore refuse;
    - no PVC being deleted on a local-path PV outside the approvals;
    - no delete helper Pod except for an approved PV.
    An approved name whose PV has another UID counts as not approved."""
    approved = approvals(allowed)
    pvs = items(pvs_path, 'PersistentVolume')
    local = {pv['metadata']['name']: pv for pv in pvs if local_path_pv(pv)}
    pvcs = items(pvcs_path, 'PersistentVolumeClaim')
    by_uid = {(pvc.get('metadata') or {}).get('uid'): pvc for pvc in pvcs}
    ok = {name for name, pv in local.items() if approved.get(name) == pv['metadata'].get('uid')}
    found = []
    for name, pv in sorted(local.items()):
        spec, phase = pv.get('spec') or {}, (pv.get('status') or {}).get('phase')
        if spec.get('persistentVolumeReclaimPolicy') != 'Delete' or name in ok:
            continue
        claim = spec.get('claimRef') or {}
        pvc = by_uid.get(claim.get('uid'))
        meta = (pvc or {}).get('metadata') or {}
        if phase != 'Bound' or pv['metadata'].get('deletionTimestamp') or pvc is None \
                or meta.get('namespace') != claim.get('namespace') or meta.get('name') != claim.get('name') \
                or (pvc.get('spec') or {}).get('volumeName') != name or meta.get('deletionTimestamp'):
            found.append('PV %s (%s, its claim not Bound to it now)' % (name, phase))
    for pvc in pvcs:
        volume = (pvc.get('spec') or {}).get('volumeName')
        if pvc['metadata'].get('deletionTimestamp') and volume in local and volume not in ok:
            found.append('PVC %s/%s being deleted' % (pvc['metadata'].get('namespace'), pvc['metadata'].get('name')))
    for pod in items(pods_path, 'Pod'):
        name = str(pod['metadata'].get('name', ''))
        if pod['metadata'].get('namespace') == NAMESPACE and name.startswith('helper-pod-delete-') \
                and name[len('helper-pod-delete-'):] not in ok:
            found.append('helper Pod %s' % name)
    if found:
        raise Refused('deletes outside the approved probes are pending: %s' % ', '.join(found[:10]))
    print('GATE: no local-path delete is pending outside %s' % (', '.join(sorted(ok)) or 'nothing'))
    return 0


def overlaps(a, b):
    a, b = posixpath.normpath(a), posixpath.normpath(b)
    return a == b or a.startswith(b.rstrip('/') + '/') or b.startswith(a.rstrip('/') + '/')


def items(path, kind):
    doc = load(path)
    if doc.get('kind') != 'List' or not isinstance(doc.get('items'), list):
        raise Refused('%s is not a %s list (kubectl get -A -o json)' % (path, kind))
    if any(item.get('kind') not in (None, kind) for item in doc['items']):
        raise Refused('%s holds objects other than %s' % (path, kind))
    return doc['items']


def unescape(field):
    return re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), field)


def mountinfo_rows(text):
    rows = []
    for line in text.splitlines():
        fields = line.split(' ')
        if len(fields) < 10 or '-' not in fields[6:] or not fields[0].isdigit() or not fields[1].isdigit() \
                or not re.fullmatch(r'[0-9]+:[0-9]+', fields[2]):
            raise Refused('a mountinfo line is malformed')
        rows.append({'id': fields[0], 'parent': fields[1], 'dev': fields[2], 'root': unescape(fields[3]),
                     'target': unescape(fields[4])})
    if not rows:
        raise Refused('the mountinfo is empty')
    if len({row['id'] for row in rows}) != len(rows):
        raise Refused('the mountinfo repeats a mount ID')
    return rows


def under(path, base):
    return path == base or path.startswith(base.rstrip('/') + '/')


def ancestors(row, by_id):
    seen, found = set(), set()
    while row['parent'] in by_id and row['parent'] not in seen:
        seen.add(row['parent'])
        row = by_id[row['parent']]
        found.add(row['id'])
    return found


def cmd_mounts(mountinfo_path, directory, st_dev):
    """F2 and F3 on the node. MOUNTS only when it is clear that the directory is reached by one path alone and
    nothing is mounted on it; anything unclear refuses (PM 12-13: F stops when it cannot prove this).
    - Nothing mounted at or under DIR.
    - No hidden mounts on the way (#134 review r4): for every mount at, above or on the device of DIR, each
      other mount whose target is at or above its own must be one of its parents (mount and parent IDs). A
      stacked or covering mount refuses, so the holder below is the mount that really serves DIR.
    - The holder (the deepest mount above DIR) is on DIR's device (`stat -c %d`), and DIR's place in that
      filesystem is the holder's root plus the rest of the path.
    - No other mount of that device has a root at, above or below that place (#134 review r3/r4): DIR, a part
      of it, or a directory holding it (ROOT bound elsewhere, a second mount of the whole filesystem) shown at
      another path refuses."""
    if not directory.startswith('/') or posixpath.normpath(directory) != directory or directory == '/':
        raise Refused('DIR is not a normalized absolute path')
    if not st_dev.isdigit():
        raise Refused('ST_DEV is not a decimal device number')
    dev = int(st_dev)
    major, minor = ((dev >> 8) & 0xfff) | ((dev >> 32) & ~0xfff), (dev & 0xff) | ((dev >> 12) & ~0xff)
    device = '%d:%d' % (major, minor)
    with open(mountinfo_path, encoding='utf-8', errors='surrogateescape') as stream:
        rows = mountinfo_rows(stream.read())
    by_id = {row['id']: row for row in rows}
    found = sorted(row['target'] for row in rows if under(row['target'], directory))
    if found:
        raise Refused('mounted at or under the directory: %s' % ', '.join(found[:5]))
    relevant = [row for row in rows if under(directory, row['target']) or row['dev'] == device]
    for row in relevant:
        parents = ancestors(row, by_id)
        covers = sorted(other['target'] for other in rows if other is not row and under(row['target'], other['target'])
                        and other['id'] not in parents)
        if covers:
            raise Refused('the mount at %s is stacked on or hidden by %s' % (row['target'], ', '.join(covers[:5])))
    holders = [row for row in rows if under(directory, row['target'])]
    if not holders:
        raise Refused('no mount holds the directory')
    holder = max(holders, key=lambda row: len(row['target'].rstrip('/')))
    if holder['dev'] != device:
        raise Refused('the mount holding the directory is not on its device %s' % device)
    rest = directory[len(holder['target'].rstrip('/')):]
    inside = posixpath.normpath(holder['root'].rstrip('/') + rest) if rest else holder['root']
    views = sorted(row['target'] for row in rows if row is not holder and row['dev'] == device
                   and (under(row['root'], inside) or under(inside, row['root'])))
    if views:
        raise Refused('the directory, a part of it or a directory holding it is mounted elsewhere: %s'
                      % ', '.join(views[:5]))
    print('MOUNTS: nothing at, under or of %s' % directory)
    return 0


def identical(a, b):
    """Two reads of one PV agree on what the manual path relies on (#134 review r2)."""
    def key(pv):
        spec = pv.get('spec') or {}
        claim = spec.get('claimRef') or {}
        return (pv['metadata'].get('name'), pv['metadata'].get('uid'), pv_path(spec),
                spec.get('persistentVolumeReclaimPolicy'), (pv.get('status') or {}).get('phase'),
                claim.get('uid'), claim.get('namespace'), claim.get('name'))
    return key(a) == key(b)


def cmd_manual(pv_path_arg, pvs_path, pvcs_path, pods_path, root):
    """The cluster side of the manual path (#134): PV_JSON must be a Released local-path Delete PV whose directory
    is pvc-<claim UID>_<namespace>_<claim> directly under ROOT, and nothing may still use it, read now across all
    namespaces: no PVC with the claim's UID or bound to the PV, no other PV whose path overlaps the directory
    (either way), no Pod with a volume from the claim, no Pod hostPath overlapping it (a delete helper mounts
    ROOT, so a helper still running refuses). Paths are compared as written and as resolved on this node (the
    tool runs there), so a symlink to the directory counts (#134 review r1). Prints the names the node-side
    checks use; run again right before rm, its output must be the same."""
    if not root.startswith('/') or posixpath.normpath(root) != root or root == '/':
        raise Refused('ROOT is not a normalized absolute path')
    pv = load(pv_path_arg)
    spec = pv.get('spec') or {}
    claim = spec.get('claimRef') or {}
    if pv.get('kind') != 'PersistentVolume' or not local_path_pv(pv):
        raise Refused('not a local-path PersistentVolume')
    if spec.get('persistentVolumeReclaimPolicy') != 'Delete' or (pv.get('status') or {}).get('phase') != 'Released':
        raise Refused('the PV is not a Released Delete PV')
    if not spec.get('local'):
        raise Refused('the PV is not a local PV')
    path = pv_path(spec)
    if not all(isinstance(claim.get(key), str) and claim[key] for key in ('uid', 'namespace', 'name')):
        raise Refused('the PV has no full claimRef')
    expected = posixpath.join(root, 'pvc-%s_%s_%s' % (claim['uid'], claim['namespace'], claim['name']))
    if path != expected:
        raise Refused('the PV path %r is not %r' % (path, expected))
    name = pv['metadata']['name']
    if os.path.realpath(path) != path:
        raise Refused('the directory path %r is not canonical on this node' % path)
    if any(item['metadata'].get('uid') == claim['uid'] or (item.get('spec') or {}).get('volumeName') == name
           for item in items(pvcs_path, 'PersistentVolumeClaim')):
        raise Refused('a PVC still has the claim UID or is bound to the PV')
    listed = items(pvs_path, 'PersistentVolume')
    same = [other for other in listed if other['metadata'].get('name') == name]
    if len(same) != 1 or not identical(same[0], pv):
        raise Refused('the PV list does not hold this PV unchanged (UID, claimRef, path, phase, policy); read again')
    for other in listed:
        other_path = pv_path(other.get('spec') or {})
        if other is not same[0] and other_path \
                and (overlaps(other_path, path) or overlaps(os.path.realpath(other_path), path)):
            raise Refused('PV %s uses a path overlapping the directory' % other['metadata'].get('name'))
    for pod in items(pods_path, 'Pod'):
        where = '%s/%s' % (pod['metadata'].get('namespace'), pod['metadata'].get('name'))
        for volume in (pod.get('spec') or {}).get('volumes') or []:
            source = volume.get('persistentVolumeClaim') or {}
            if pod['metadata'].get('namespace') == claim['namespace'] and source.get('claimName') == claim['name']:
                raise Refused('Pod %s uses the claim' % where)
            host = (volume.get('hostPath') or {}).get('path')
            if isinstance(host, str) and (overlaps(host, path) or overlaps(os.path.realpath(host), path)):
                raise Refused('Pod %s has a hostPath overlapping the directory (a helper still running?)' % where)
    print('PV %s uid %s' % (name, pv['metadata']['uid']))
    print('claim %s/%s uid %s' % (claim['namespace'], claim['name'], claim['uid']))
    print('DIR %s' % path)
    return 0


RUN = re.compile(r'r[0-9]{12}')
PROBE = re.compile(r'[a-z]')
WRITER_IMAGE = 'rancher/mirrored-library-busybox:1.37.0'


def probe_objects(run, name):
    """The disposable objects of the production check: namespace issue134-check-RUN (restricted Pod Security), PVC
    probe-NAME (class local-path, Delete, 1Mi) and Pod writer-NAME, which mounts it read-write as UID 10001, writes
    one file and exits. Its read-write mount relabels the volume to the writer's own MCS level, as a service Pod
    would. The image is the helper's busybox, already on the node (imagePullPolicy Never)."""
    if not RUN.fullmatch(run) or not PROBE.fullmatch(name):
        raise Refused('RUN must be r + 12 digits and NAME one lower-case letter')
    namespace = 'issue134-check-%s' % run
    labels = {'app.kubernetes.io/part-of': 'issue134-check'}
    ns = {'apiVersion': 'v1', 'kind': 'Namespace',
          'metadata': {'name': namespace, 'labels': dict(labels, **{
              'pod-security.kubernetes.io/enforce': 'restricted',
              'pod-security.kubernetes.io/enforce-version': 'v1.36'})}}
    pvc = {'apiVersion': 'v1', 'kind': 'PersistentVolumeClaim',
           'metadata': {'name': 'probe-%s' % name, 'namespace': namespace, 'labels': labels},
           'spec': {'storageClassName': 'local-path', 'accessModes': ['ReadWriteOnce'],
                    'resources': {'requests': {'storage': '1Mi'}}}}
    pod = {'apiVersion': 'v1', 'kind': 'Pod',
           'metadata': {'name': 'writer-%s' % name, 'namespace': namespace, 'labels': labels},
           'spec': {'restartPolicy': 'Never', 'automountServiceAccountToken': False,
                    'enableServiceLinks': False,
                    'securityContext': {'runAsNonRoot': True, 'runAsUser': 10001, 'runAsGroup': 10001,
                                        'seccompProfile': {'type': 'RuntimeDefault'}},
                    'containers': [{
                        'name': 'writer', 'image': WRITER_IMAGE, 'imagePullPolicy': 'Never',
                        'command': ['sh', '-c', 'echo issue134 > /data/probe'],
                        'securityContext': {'allowPrivilegeEscalation': False, 'readOnlyRootFilesystem': True,
                                            'capabilities': {'drop': ['ALL']}},
                        'resources': {'requests': {'cpu': '10m', 'memory': '16Mi'},
                                      'limits': {'cpu': '100m', 'memory': '32Mi'}},
                        'volumeMounts': [{'name': 'probe', 'mountPath': '/data'}]}],
                    'volumes': [{'name': 'probe', 'persistentVolumeClaim': {'claimName': 'probe-%s' % name}}]}}
    return ns, pvc, pod


def cmd_probe(run, name, outdir):
    objects = probe_objects(run, name)
    try:
        os.mkdir(outdir, 0o700)
    except OSError:
        raise Refused('OUTDIR must be a new directory') from None
    for filename, doc in zip(('namespace.json', 'pvc.json', 'pod.json'), objects):
        write(os.path.join(outdir, filename), doc)
    print('namespace %s, PVC %s, Pod %s' % (objects[0]['metadata']['name'], objects[1]['metadata']['name'],
                                           objects[2]['metadata']['name']))
    return 0


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    commands = {('inventory', 1): cmd_inventory, ('patch', 2): cmd_patch, ('rollback', 2): cmd_rollback,
                ('verify', 1): cmd_verify, ('cause', 6): cmd_cause, ('manual', 5): cmd_manual,
                ('probe', 3): cmd_probe, ('plain', 1): cmd_plain, ('root', 1): cmd_root,
                ('mounts', 3): cmd_mounts, ('fresh', 5): cmd_fresh}
    command = commands.get((argv[0], len(argv) - 1)) if argv else None
    if argv and argv[0] == 'gate' and len(argv) >= 4:
        command = cmd_gate
    if command is None:
        print('usage: inventory PVS | patch CM OUT | verify CM | plain CM | root CM | rollback CM OUT | '
              'mounts MOUNTINFO DIR ST_DEV | fresh plain|fixed CM PODS PODS CM | '
              'cause POD LOG AVC DIRCTX VOLID INSPECT | '
              'manual PV PVS PVCS PODS ROOT | probe RUN NAME OUTDIR | gate PVS PVCS PODS [NAME=UID...]')
        return 2
    try:
        return command(*argv[1:])
    except Refused as refused:
        print('REFUSED: %s' % refused)
        return 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as error:
        print('FAILED: an input could not be read (%s)' % type(error).__name__)
        return 2


if __name__ == '__main__':
    sys.exit(main())
