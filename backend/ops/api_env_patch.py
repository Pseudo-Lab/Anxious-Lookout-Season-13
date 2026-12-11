"""#124 B5: the api Deployment patch that removes the chatbot runner parts (emit/verify only).
Operator entry: infra/hosting/render-api-env.sh.

render ENABLE DEPLOYMENT_JSON [CONFIGMAP_JSON]  -> JSON patch on stdout, summary (names only) on stderr
verify BEFORE_JSON AFTER_JSON --expect patch --enable ENABLE [--configmap CONFIGMAP_JSON]
verify BEFORE_JSON AFTER_JSON --expect image --image REPO@sha256:DIGEST
restore ORIGINAL_JSON CURRENT_JSON  -> JSON patch putting the pre-patch pod template back (only while the DB is 0011)
verify CURRENT_JSON AFTER_JSON --expect restore --original ORIGINAL_JSON
verify-pod CURRENT_JSON --selinux-level LEVEL  -> the unrouted check Pod (label hosting-ops, PVCs read-only, the image
        volume's SELinux level, #128) from the patched api template
        -> exit 0 only when AFTER differs from BEFORE by exactly the expected change

The patch may change only (PM decision on #124, 2026-12-10):
  1. the api container env: drop chatbot-only keys; RESEARCH_AGENT_API_ENABLE keeps its live literal
     value (the input must equal it) or, when absent, is added with the input value;
  2. the runner-only initContainers, volumes and api volumeMounts named in RUNNER_* below.
Every other field stays. The names are the ones the removed ops/runner_rollout.py wrote; the
runbook's live dump confirms them, and anything else runner-like refuses (never guessed).
It reads saved dumps only: no cluster access, no credentials. Standard library only.
"""
import copy
import json
import posixpath
import re
import sys

FLAG = 'RESEARCH_AGENT_API_ENABLE'
# API_INTERNAL_CALLBACK_ON_PUBLIC: the runner callback switch of app/serve.py (removed by #124), seen on the development VM (step 0).
CHATBOT_ENV_EXACT = {'RESEARCH_STREAM_ENABLE', 'STREAM_TRACE', 'M2_RUNNER_CALLBACK_TRANSITION', 'API_INTERNAL_CALLBACK_ON_PUBLIC'}
CHATBOT_ENV_PREFIXES = ('CODEX_', 'RUNNER_', 'ROLLOUT_')
# The exact shapes the removed ops/runner_rollout.py (3a3fd94) wrote. A name alone never qualifies: the volume
# source, the api mount path and the initContainer's mounts must match too (review B5 r1); anything else refuses.
REVIEWED_INIT = {'runner-pool-input': {('pool-input', '/run/pool-input', True), ('pool-private', '/run/pool-private', False)}}
REVIEWED_API_MOUNTS = {'pool-private': ('/run/pool-private', True), 'runner-kube': ('/run/runner-kube', True)}
RETIRED_NAMES = {'runner-private-input', 'runner-input', 'runner-private', 'owner-input'}  # older writers: never reviewed
KEPT_SECRET_VOLUMES = {'hosting-api'}
IMAGE_PATH = '/var/lib/posts/images'
VERIFY_POD_SOURCES = {'persistentVolumeClaim', 'secret', 'configMap', 'emptyDir', 'downwardAPI', 'projected'}
SELINUX_LEVEL = re.compile(r's0:c(0|[1-9][0-9]{0,3}),c(0|[1-9][0-9]{0,3})')


def reviewed_volume(volume):
    name, kinds = volume.get('name'), set(volume) - {'name'}
    if name == 'pool-input':
        return kinds == {'secret'} and volume['secret'].get('secretName') == 'hosting-runner-pool-v2'
    if name == 'pool-private':
        return kinds == {'emptyDir'} and volume['emptyDir'].get('medium') == 'Memory'
    if name == 'runner-kube':
        sources = volume.get('projected', {}).get('sources', [])
        return (kinds == {'projected'} and len(sources) == 2
                and set(sources[0]) == {'serviceAccountToken'} and sources[0]['serviceAccountToken'].get('path') == 'token'
                and set(sources[1]) == {'configMap'} and sources[1]['configMap'].get('name') == 'kube-root-ca.crt')
    return False


RUNNER_VOLUMES = {'pool-input', 'pool-private', 'runner-kube'}
NOISE_METADATA = ('resourceVersion', 'generation', 'managedFields', 'uid', 'creationTimestamp')
NOISE_ANNOTATIONS = ('deployment.kubernetes.io/revision', 'kubectl.kubernetes.io/last-applied-configuration')


class Refused(Exception):
    pass


def chatbot_env(name):
    return name in CHATBOT_ENV_EXACT or name.startswith(CHATBOT_ENV_PREFIXES)


def workload_index(deployment, names=('api', 'web')):
    """The single container of m2-hosting/api or m2-hosting/web, named like its Deployment."""
    meta = deployment.get('metadata', {})
    name = meta.get('name')
    if deployment.get('kind') != 'Deployment' or name not in names or meta.get('namespace') != 'm2-hosting':
        raise Refused('not the m2-hosting/' + ' or '.join(names) + ' Deployment')
    containers = deployment['spec']['template']['spec']['containers']
    if len(containers) != 1 or containers[0].get('name') != name:
        raise Refused('expected exactly one container named ' + name)
    return 0


def api_index(deployment):
    return workload_index(deployment, ('api',))


def transform(deployment, enable, configmap=None):
    """The patched Deployment and a summary of what changed (names and counts only)."""
    if enable not in ('true', 'false'):
        raise Refused('RESEARCH_AGENT_API_ENABLE must be true or false')
    result = copy.deepcopy(deployment)
    spec = result['spec']['template']['spec']
    api = spec['containers'][api_index(result)]
    for source in api.get('envFrom', []):
        if set(source) != {'configMapRef'}:
            raise Refused('envFrom other than a ConfigMap reference')
        name = source['configMapRef'].get('name')
        if configmap is None or configmap.get('metadata', {}).get('name') != name:
            raise Refused('envFrom ConfigMap dump is required')
        keys = sorted(k for k in configmap.get('data', {}) if chatbot_env(k) or k == FLAG)
        if keys:
            raise Refused('chatbot or flag keys in envFrom ConfigMap: ' + ','.join(keys))
    env = api.get('env', [])
    removed_env = [e['name'] for e in env if chatbot_env(e['name'])]
    kept = [e for e in env if not chatbot_env(e['name'])]
    flag = {'name': FLAG, 'value': enable}
    previous = [e for e in kept if e['name'] == FLAG]
    if len(previous) > 1:
        raise Refused('duplicate flag entries')
    if previous and previous[0] != {'name': FLAG, 'value': enable}:
        # #124 removes the chatbot; it never turns the PAT API on or off as a side effect.
        raise Refused('the live flag differs from the requested value (or is not a literal)')
    api['env'] = [flag if e['name'] == FLAG else e for e in kept] + ([] if previous else [flag])
    retired = sorted({v['name'] for v in spec.get('volumes', [])} & RETIRED_NAMES
                     | {c['name'] for c in spec.get('initContainers', [])} & RETIRED_NAMES)
    if retired:
        raise Refused('unreviewed runner objects of an older writer: ' + ','.join(retired))
    for volume in spec.get('volumes', []):
        if volume['name'] in RUNNER_VOLUMES and not reviewed_volume(volume):
            raise Refused('unreviewed shape of volume ' + volume['name'])
    for mount in api.get('volumeMounts', []):
        if mount['name'] == 'pool-input' or (mount['name'] in REVIEWED_API_MOUNTS
                                             and (mount.get('mountPath'), bool(mount.get('readOnly'))) != REVIEWED_API_MOUNTS[mount['name']]):
            raise Refused('unreviewed api mount of ' + mount['name'])
    removed_init = []
    for container in spec.get('initContainers', []):
        mounts = {(m['name'], m.get('mountPath'), bool(m.get('readOnly'))) for m in container.get('volumeMounts', [])}
        if REVIEWED_INIT.get(container['name']) != mounts or len(container.get('volumeMounts', [])) != len(mounts):
            raise Refused('unreviewed initContainer: ' + container['name'])
        removed_init.append(container['name'])
    spec.pop('initContainers', None)
    removed_mounts = [m['name'] for m in api.get('volumeMounts', []) if m['name'] in RUNNER_VOLUMES]
    api['volumeMounts'] = [m for m in api.get('volumeMounts', []) if m['name'] not in RUNNER_VOLUMES]
    removed_volumes = [v['name'] for v in spec.get('volumes', []) if v['name'] in RUNNER_VOLUMES]
    spec['volumes'] = [v for v in spec.get('volumes', []) if v['name'] not in RUNNER_VOLUMES]
    for volume in spec['volumes']:
        if 'projected' in volume and any('serviceAccountToken' in s for s in volume['projected'].get('sources', [])):
            raise Refused('unreviewed ServiceAccount token volume: ' + volume['name'])
        if 'secret' in volume and volume['secret'].get('secretName') not in KEPT_SECRET_VOLUMES:
            raise Refused('unreviewed Secret volume: ' + volume['name'])
    names = {v['name'] for v in spec['volumes']}
    dangling = [m['name'] for c in spec['containers'] for m in c.get('volumeMounts', []) if m['name'] not in names]
    if dangling:
        raise Refused('mount without a volume: ' + ','.join(dangling))
    summary = {'env_removed': sorted(removed_env), 'flag': {'before': enable if previous else None, 'after': enable},
               'initContainers_removed': sorted(removed_init), 'volumeMounts_removed': sorted(removed_mounts),
               'volumes_removed': sorted(removed_volumes)}
    return result, summary


def render(deployment, enable, configmap=None):
    """A JSON patch that first tests the dumped object (uid, resourceVersion, the arrays it replaces)."""
    after, summary = transform(deployment, enable, configmap)
    meta = deployment['metadata']
    if not re.fullmatch(r'[0-9a-f-]{36}', meta.get('uid', '')) or not re.fullmatch(r'[0-9]+', meta.get('resourceVersion', '')):
        raise Refused('the dump lacks metadata.uid/resourceVersion')
    before_spec, after_spec = deployment['spec']['template']['spec'], after['spec']['template']['spec']
    base = '/spec/template/spec'
    patch = [{'op': 'test', 'path': '/metadata/uid', 'value': meta['uid']},
             {'op': 'test', 'path': '/metadata/resourceVersion', 'value': meta['resourceVersion']},
             {'op': 'test', 'path': base + '/containers/0/name', 'value': 'api'}]
    for path, old, new in ((base + '/containers/0/env', before_spec['containers'][0].get('env'), after_spec['containers'][0]['env']),
                           (base + '/containers/0/volumeMounts', before_spec['containers'][0].get('volumeMounts'), after_spec['containers'][0]['volumeMounts']),
                           (base + '/volumes', before_spec.get('volumes'), after_spec['volumes'])):
        if old is None:
            patch.append({'op': 'add', 'path': path, 'value': new})
        elif old != new:
            patch += [{'op': 'test', 'path': path, 'value': old}, {'op': 'replace', 'path': path, 'value': new}]
    if 'initContainers' in before_spec:
        patch += [{'op': 'test', 'path': base + '/initContainers', 'value': before_spec['initContainers']},
                  {'op': 'remove', 'path': base + '/initContainers'}]
    return patch, summary


def restore(original, current):
    """Rollback before 0012 only: put the saved pre-patch pod template back on the same object."""
    api_index(original)
    api_index(current)
    meta = current['metadata']
    if original['metadata'].get('uid') != meta.get('uid'):
        raise Refused('the saved spec belongs to a different Deployment object')
    if not re.fullmatch(r'[0-9]+', meta.get('resourceVersion', '')):
        raise Refused('the current dump lacks metadata.resourceVersion')
    return [{'op': 'test', 'path': '/metadata/uid', 'value': meta['uid']},
            {'op': 'test', 'path': '/metadata/resourceVersion', 'value': meta['resourceVersion']},
            {'op': 'replace', 'path': '/spec/template/spec', 'value': original['spec']['template']['spec']}]


def selinux_level(level):
    """#128: the same rule as ops/issue124_selinux.py check_level (this tool runs with python -I, standalone)."""
    match = SELINUX_LEVEL.fullmatch(level) if isinstance(level, str) else None
    if not match or not int(match.group(1)) < int(match.group(2)) <= 1023:
        raise Refused('the SELinux level is not of the form s0:cA,cB with A < B <= 1023')
    return level


def verify_pod(deployment, level):
    """An unrouted Pod from the api Deployment's own template (#124 B5 r1: 0012 is checked before writes resume).

    Same image, env, Secrets and probes; label app=hosting-ops (the reviewed path to PostgreSQL; no Service selects
    it); every PersistentVolumeClaim and its mounts read-only; never restarts; stops itself after one hour.
    #128: a read-only mount is not relabelled, so on an SELinux-enforcing node the Pod runs with the MCS level the
    image volume already carries (read on the node, ops/issue124_selinux.py). The template must mount exactly one
    claim, hosting-post-images, once and whole at /var/lib/posts/images; its other volumes may only be Secret,
    ConfigMap, emptyDir, downwardAPI or projected Secret/ConfigMap/downwardAPI (no CSI, hostPath, ephemeral or
    other storage); no block device and no SELinux options of its own. Anything else refuses (#128 review)."""
    api_index(deployment)
    selinux_level(level)
    spec = copy.deepcopy(deployment['spec']['template']['spec'])
    if spec.get('initContainers'):
        raise Refused('the verify Pod is made only from the patched spec (no initContainers)')
    if any('seLinuxOptions' in (part.get('securityContext') or {}) for part in [spec] + spec['containers']):
        raise Refused('the api template sets SELinux options of its own')
    claims = []
    for volume in spec.get('volumes', []):
        sources = set(volume) - {'name'}
        # #128 review: only sources that cannot write to or relabel existing storage, besides the one claim
        if len(sources) != 1 or not sources <= VERIFY_POD_SOURCES:
            raise Refused('the api template has a volume source the verify Pod does not take')
        if 'projected' in sources and any(set(part) - {'secret', 'configMap', 'downwardAPI'}
                                          for part in volume['projected'].get('sources', [])):
            raise Refused('the api template has a projected source the verify Pod does not take')
        if 'persistentVolumeClaim' in volume:
            volume['persistentVolumeClaim']['readOnly'] = True
            claims.append((volume['name'], volume['persistentVolumeClaim'].get('claimName')))
    if len(claims) != 1 or claims[0][1] != 'hosting-post-images':
        raise Refused('the api template must mount exactly one claim, hosting-post-images')
    container = spec['containers'][0]
    if container.get('volumeDevices'):
        raise Refused('the api template has a block device')
    mounts = [mount for mount in container.get('volumeMounts', []) if mount.get('name') == claims[0][0]]
    # The claim is mounted once, whole, at the image path the image tools read (POST_IMAGE_ROOT's parent)
    if len(mounts) != 1 or set(mounts[0]) - {'name', 'mountPath', 'readOnly'} \
            or mounts[0].get('mountPath') != IMAGE_PATH:
        raise Refused('the api template must mount hosting-post-images once, whole, at /var/lib/posts/images')
    # #128 review r2: no other volume may cover the image path or anything under it (a sibling such as /tmp is fine)
    for mount in container.get('volumeMounts', []):
        path = posixpath.normpath('/' + (mount.get('mountPath') or '').lstrip('/'))  # '//x' and 'x' compare as '/x'
        if mount is not mounts[0] and (path == IMAGE_PATH or path.startswith(IMAGE_PATH + '/')):
            raise Refused('another volume is mounted at or under /var/lib/posts/images')
    mounts[0]['readOnly'] = True
    spec.setdefault('securityContext', {})['seLinuxOptions'] = {'level': level}
    spec['restartPolicy'] = 'Never'
    spec['activeDeadlineSeconds'] = 3600
    return {'apiVersion': 'v1', 'kind': 'Pod',
            'metadata': {'name': 'issue124-verify', 'namespace': 'm2-hosting', 'labels': {'app': 'hosting-ops'}},
            'spec': spec}


def normalized(deployment):


    value = copy.deepcopy(deployment)
    value.pop('status', None)
    meta = value.get('metadata', {})
    for key in NOISE_METADATA:
        meta.pop(key, None)
    annotations = meta.get('annotations', {})
    for key in NOISE_ANNOTATIONS:
        annotations.pop(key, None)
    if not annotations:
        meta.pop('annotations', None)
    return value


def differences(left, right, path=''):
    """Paths where two JSON values differ (names only, never values: env values may be private)."""
    if isinstance(left, dict) and isinstance(right, dict):
        return [d for key in sorted(set(left) | set(right)) for d in differences(left.get(key), right.get(key), f'{path}/{key}')]
    if isinstance(left, list) and isinstance(right, list) and len(left) == len(right):
        return [d for i, (a, b) in enumerate(zip(left, right)) for d in differences(a, b, f'{path}/{i}')]
    return [] if left == right else [path or '/']


def verify(before, after, expect, enable=None, image=None, configmap=None, original=None):
    if before['metadata'].get('uid') != after['metadata'].get('uid'):
        raise Refused('a different Deployment object (uid changed)')
    if expect == 'patch':
        expected, _ = transform(before, enable, configmap)
    elif expect == 'image':
        if not image or not re.fullmatch(r'[a-zA-Z0-9._/:-]+@sha256:[0-9a-f]{64}', image):
            raise Refused('an immutable image reference is required')
        expected = copy.deepcopy(before)
        # api or web (review B5 r1): the same Deployment object, only its single container's image changes.
        if workload_index(after) != workload_index(before) or after['metadata']['name'] != before['metadata']['name']:
            raise Refused('a different workload')
        expected['spec']['template']['spec']['containers'][workload_index(before)]['image'] = image
    elif expect == 'restore':
        if original is None:
            raise Refused('the saved pre-patch dump is required')
        expected = copy.deepcopy(before)
        expected['spec']['template']['spec'] = copy.deepcopy(original['spec']['template']['spec'])
    else:
        raise Refused('expect patch, image or restore')
    extra = differences(normalized(expected), normalized(after))
    if extra:
        raise Refused('unexpected Deployment differences at: ' + ', '.join(extra))
    return differences(normalized(before), normalized(after))


def load(path):
    with open(path) as source:
        return json.load(source)


def main(argv):
    try:
        if argv[:1] == ['render'] and len(argv) in (3, 4):
            enable = argv[1]
            patch, summary = render(load(argv[2]), enable, load(argv[3]) if len(argv) == 4 else None)
            print(json.dumps(summary, sort_keys=True), file=sys.stderr)
            print(json.dumps(patch, separators=(',', ':')))
        elif argv[:1] == ['verify-pod'] and len(argv) == 4 and argv[2] == '--selinux-level':
            print(json.dumps(verify_pod(load(argv[1]), argv[3]), separators=(',', ':')))
        elif argv[:1] == ['restore'] and len(argv) == 3:
            print(json.dumps(restore(load(argv[1]), load(argv[2])), separators=(',', ':')))
        elif argv[:1] == ['verify'] and len(argv) >= 5:
            options = dict(zip(argv[3::2], argv[4::2]))
            if set(options) - {'--expect', '--enable', '--image', '--configmap', '--original'}:
                raise Refused('unknown option')
            changed = verify(load(argv[1]), load(argv[2]), options.get('--expect'), options.get('--enable'),
                             options.get('--image'), load(options['--configmap']) if '--configmap' in options else None,
                             load(options['--original']) if '--original' in options else None)
            print(json.dumps({'pass': True, 'changed_paths': changed}, sort_keys=True))
        else:
            raise Refused('usage: render ENABLE DEPLOYMENT [CONFIGMAP] | restore ORIGINAL CURRENT | verify-pod CURRENT --selinux-level LEVEL | verify BEFORE AFTER --expect patch|image|restore ...')
    except (Refused, KeyError, ValueError) as error:
        print('REFUSED: ' + (str(error) if isinstance(error, Refused) else 'malformed input'), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
