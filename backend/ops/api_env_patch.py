"""#124 B5: the api Deployment patch that removes the chatbot runner parts (emit/verify only).
Operator entry: infra/hosting/render-api-env.sh.

render ENABLE DEPLOYMENT_JSON [CONFIGMAP_JSON]  -> JSON patch on stdout, summary (names only) on stderr
verify BEFORE_JSON AFTER_JSON --expect patch --enable ENABLE [--configmap CONFIGMAP_JSON]
verify BEFORE_JSON AFTER_JSON --expect image --image REPO@sha256:DIGEST
restore ORIGINAL_JSON CURRENT_JSON  -> JSON patch putting the pre-patch pod template back (only while the DB is 0011)
verify CURRENT_JSON AFTER_JSON --expect restore --original ORIGINAL_JSON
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
import re
import sys

FLAG = 'RESEARCH_AGENT_API_ENABLE'
CHATBOT_ENV_EXACT = {'RESEARCH_STREAM_ENABLE', 'STREAM_TRACE', 'M2_RUNNER_CALLBACK_TRANSITION'}
CHATBOT_ENV_PREFIXES = ('CODEX_', 'RUNNER_', 'ROLLOUT_')
RUNNER_INIT_CONTAINERS = {'runner-pool-input', 'runner-private-input'}
RUNNER_VOLUMES = {'pool-input', 'pool-private', 'runner-kube', 'runner-input', 'runner-private', 'owner-input'}
KEPT_SECRET_VOLUMES = {'hosting-api'}
NOISE_METADATA = ('resourceVersion', 'generation', 'managedFields', 'uid', 'creationTimestamp')
NOISE_ANNOTATIONS = ('deployment.kubernetes.io/revision', 'kubectl.kubernetes.io/last-applied-configuration')


class Refused(Exception):
    pass


def chatbot_env(name):
    return name in CHATBOT_ENV_EXACT or name.startswith(CHATBOT_ENV_PREFIXES)


def api_index(deployment):
    meta = deployment.get('metadata', {})
    if deployment.get('kind') != 'Deployment' or meta.get('name') != 'api' or meta.get('namespace') != 'm2-hosting':
        raise Refused('not the m2-hosting/api Deployment')
    containers = deployment['spec']['template']['spec']['containers']
    found = [i for i, c in enumerate(containers) if c.get('name') == 'api']
    if len(containers) != 1 or found != [0]:
        raise Refused('expected exactly one container named api')
    return 0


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
    removed_init = [c['name'] for c in spec.get('initContainers', []) if c['name'] in RUNNER_INIT_CONTAINERS]
    remaining_init = [c for c in spec.get('initContainers', []) if c['name'] not in RUNNER_INIT_CONTAINERS]
    if remaining_init:
        raise Refused('unreviewed initContainers: ' + ','.join(c['name'] for c in remaining_init))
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
        expected['spec']['template']['spec']['containers'][api_index(before)]['image'] = image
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
            raise Refused('usage: render ENABLE DEPLOYMENT [CONFIGMAP] | restore ORIGINAL CURRENT | verify BEFORE AFTER --expect patch|image|restore ...')
    except (Refused, KeyError, ValueError) as error:
        print('REFUSED: ' + (str(error) if isinstance(error, Refused) else 'malformed input'), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
