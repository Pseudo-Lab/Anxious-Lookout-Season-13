"""#124 step 4.3 (production decision G2, 2026-12-11): finalize one deleted runner namespace whose content is proven
gone, pinned to its UID (#61 option 1, user decision 2026-11-02). Run as root on the node, once per namespace:

    python3 -I -B backend/ops/issue124_finalize_ns.py NAMESPACE UID     (NAMESPACE and UID from the gate packet)

This is the tool G2 names, infra/hosting/m3/multi-user-runners/issue61/w1c-finalize-ns.py of b326d38
(sha256 970dbec96fc96b65ee02bb0a8d7220d97bbb7ca818aad135f4ccd5326dd0467b). That copy fixed the development VM's
`runner-control` and its UID in the source. Here the name and the UID are the two arguments: NAMESPACE must be
one of the #124 runner namespaces and UID a lowercase UUID, else rc 3 before any read. #128 review adds two
prechecks (a non-empty resourceVersion, the APIService state G2 approved). #130 prints the finalize call's HTTP status
and Status reason, and retries a 409 Conflict (PM decision 2026-12-12): rc 4 is new.

Why: a namespace deleted in step 4.3 stays Terminating with all content removed, because namespace finalization
waits on API discovery, which fails while the metrics.k8s.io APIService has no endpoints (no TCP10250 grant, #13).
Only this namespace is touched; the APIService and the firewall are not.

0. answer probe (read-only, #130): `kubectl get --raw` of an absent namespace with -v=6 must read back as HTTP 404
   and reason NotFound. Otherwise this kubectl's answers cannot be read, a conflict could not be told apart, and
   the tool refuses (rc 3) before the precheck.
1. precheck (read-only; any failure refuses, nothing changed):
   - the namespace exists with exactly that name and UID, a non-empty resourceVersion, phase Terminating, a
     deletionTimestamp, and spec.finalizers == ["kubernetes"];
   - its conditions say NamespaceContentRemaining=False, NamespaceDeletionContentFailure=False and
     NamespaceFinalizersRemaining=False (each present); NamespaceDeletionDiscoveryFailure, if True, names only
     metrics.k8s.io/v1beta1;
   - every APIService is Available, except v1beta1.metrics.k8s.io, which may be Available=False with reason
     MissingEndpoints (G2); read before the enumeration and again right before the finalize call;
   - authoritative enumeration through the API: GET /api/v1 and every group version from GET /apis; every
     namespaced resource with the list verb (subresources excluded) is listed in NAMESPACE and must be
     empty. The only group version allowed to fail is metrics.k8s.io/v1beta1 (an aggregated API that computes
     metrics and stores no objects); any other discovery or list failure refuses.
2. finalize: PUT /api/v1/namespaces/NAMESPACE/finalize with the object as read (its uid and
   resourceVersion, so a replaced or changed namespace is refused) and spec.finalizers = []. kubectl runs with
   -v=6; on a refusal the tool prints the HTTP status and the Status reason only (never the message or a body).
   A refusal read as exactly HTTP 409 with reason Conflict is the API server refusing the precondition: nothing was
   written. Then the tool waits CONFLICT_PAUSE s and starts again at 1, every check from the start; at most
   CONFLICT_ATTEMPTS finalize calls in one run. Any other refusal, an answer that cannot be read, or a failed or
   timed-out call is rc 5 as before.
3. postcheck (read-only, bounded 60 s): the namespace is gone. Still present with the same UID, another UID,
   or a failed lookup is not reported as done.
rc: 0 finalized and gone; 3 probe or precheck refused (in any attempt), nothing changed; 4 every finalize call
was refused with 409 Conflict, nothing changed; 5 the finalize call failed or its answer is not a 409 Conflict (do not
rerun; back checks read-only); 8 finalize answered but the namespace is not proved gone.
Fixed messages only.
"""
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse

K3S = '/usr/local/bin/k3s'
RUNNER_NAMESPACES = ('codex-runner', 'codex-runner-rehearsal', 'runner-control', 'codex-broker', 'codex-trial')
UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}')
NS = UID = None  # set once by main() from the arguments, before any read
ALLOWED_FAILING = {'metrics.k8s.io/v1beta1'}
WAIT = max(1, min(60, int(os.environ.get('W1C_WAIT_SECONDS', 60))))  # harness may only shorten it
CONFLICT_ATTEMPTS = 3  # finalize calls in one run (#130)
CONFLICT_PAUSE = 10  # seconds before starting again after a 409 Conflict
PROBE_NS = 'issue124-finalize-probe-absent'
FIELD = re.compile(r'(\w+)="((?:[^"\\]|\\.)*)"')  # klog key="value"
OLD_RESPONSE = re.compile(r'\] (GET|PUT) (\S+) ([0-9]{3})(?: [A-Za-z ]*)? in [0-9]+ milliseconds')
SERVER_ERROR = re.compile(r'Error from server \(([A-Za-z]{1,64})\)')


class Stop(Exception):
    def __init__(self, rc, message):
        super().__init__(message)
        self.rc, self.message = rc, message


class Conflict(Exception):
    """The finalize call was refused with HTTP 409 and reason Conflict: the precondition failed, nothing written."""


def say(text):
    print(text, flush=True)


def raw(path, timeout=30):
    """(ok, parsed JSON) of a GET through the API server; never raises."""
    try:
        done = subprocess.run([K3S, 'kubectl', 'get', '--raw', path], stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=timeout, check=False)
    except Exception:
        return False, None
    if done.returncode != 0:
        return False, None
    try:
        return True, json.loads(done.stdout)
    except ValueError:
        return False, None


def answer(stderr, verb, path):
    """(HTTP status, Status reason) of kubectl -v=6 stderr for the one `verb` call to `path`; None for what cannot be
    read: no such response line or more than one, or not exactly one "Error from server (Reason)" line."""
    text = stderr.decode('utf-8', 'replace') if isinstance(stderr, bytes) else (stderr or '')
    codes = []
    for line in text.splitlines():
        if '"Response"' in line:  # structured klog (client-go 1.27 and later)
            fields = dict(FIELD.findall(line))
            status = re.match(r'([0-9]{3})(?: |$)', fields.get('status', ''))
            if fields.get('verb') == verb and urllib.parse.urlsplit(fields.get('url', '')).path == path:
                codes.append(int(status.group(1)) if status else None)
            continue
        old = OLD_RESPONSE.search(line)  # the older one-line form
        if old and old.group(1) == verb and urllib.parse.urlsplit(old.group(2)).path == path:
            codes.append(int(old.group(3)))
    reasons = SERVER_ERROR.findall(text)
    return (codes[0] if len(codes) == 1 else None), (reasons[0] if len(reasons) == 1 else None)


def probe():
    """#130: this kubectl's answers must be readable before anything relies on them."""
    path = '/api/v1/namespaces/%s' % PROBE_NS
    try:
        done = subprocess.run([K3S, 'kubectl', 'get', '--raw', path, '-v=6'], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30, check=False)
    except Exception:
        raise Stop(3, 'probe: kubectl did not answer') from None
    if done.returncode == 0 or answer(done.stderr, 'GET', path) != (404, 'NotFound'):
        raise Stop(3, 'probe: an absent namespace did not read back as HTTP 404 NotFound; this kubectl\'s answers '
                      'cannot be read, so a conflict could not be told apart')
    say('probe: kubectl answers read back (HTTP 404 NotFound for an absent namespace)')


def namespace():
    """The namespace object, None if absent (404), or raise on a failed lookup."""
    try:
        done = subprocess.run([K3S, 'kubectl', 'get', 'namespace', NS, '-o', 'json', '--ignore-not-found'],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False)
    except Exception:
        raise Stop(3, 'namespace lookup failed') from None
    if done.returncode != 0:
        raise Stop(3, 'namespace lookup failed')
    return json.loads(done.stdout) if done.stdout.strip() else None


def precheck():
    if os.geteuid() != 0:
        raise Stop(3, 'precheck: not root')
    ns = namespace()
    if ns is None:
        raise Stop(3, 'precheck: namespace %s is absent; nothing to finalize' % NS)
    meta, status = ns['metadata'], ns.get('status') or {}
    if meta.get('name') != NS:
        raise Stop(3, 'precheck: the object read is not namespace %s' % NS)
    if meta.get('uid') != UID:
        raise Stop(3, 'precheck: namespace %s has uid %s, not %s' % (NS, meta.get('uid'), UID))
    # #128 review: the finalize PUT is conditional only with a resourceVersion; without one the API server may
    # apply it unconditionally, so a missing or empty one refuses here.
    if not isinstance(meta.get('resourceVersion'), str) or not meta['resourceVersion']:
        raise Stop(3, 'precheck: namespace %s has no resourceVersion; the finalize would not be conditional' % NS)
    if status.get('phase') != 'Terminating' or not meta.get('deletionTimestamp'):
        raise Stop(3, 'precheck: namespace %s is %s (deletionTimestamp %s), not Terminating'
                   % (NS, status.get('phase'), meta.get('deletionTimestamp')))
    if (ns.get('spec') or {}).get('finalizers') != ['kubernetes']:
        raise Stop(3, 'precheck: namespace finalizers are %s' % (ns.get('spec') or {}).get('finalizers'))
    conditions = {c.get('type'): c for c in status.get('conditions', [])}
    for kind in ('NamespaceContentRemaining', 'NamespaceDeletionContentFailure', 'NamespaceFinalizersRemaining'):
        if (conditions.get(kind) or {}).get('status') != 'False':
            raise Stop(3, 'precheck: condition %s is %s' % (kind, (conditions.get(kind) or {}).get('status', 'missing')))
    discovery = conditions.get('NamespaceDeletionDiscoveryFailure') or {}
    if discovery.get('status') == 'True':
        message = discovery.get('message', '')
        if '1 failing' not in message or 'metrics.k8s.io/v1beta1' not in message:
            raise Stop(3, 'precheck: discovery failure is not only metrics.k8s.io/v1beta1')
    say('namespace %s uid %s Terminating since %s, resourceVersion %s; conditions ok'
        % (NS, UID, meta['deletionTimestamp'], meta.get('resourceVersion')))
    return ns


def apiservices():
    """#128 review, G2: every APIService is Available, except v1beta1.metrics.k8s.io, which may be
    Available=False with reason MissingEndpoints (the state the user approved). Anything else refuses."""
    ok, listing = raw('/apis/apiregistration.k8s.io/v1/apiservices')
    if not ok or not isinstance(listing, dict) or not isinstance(listing.get('items'), list) or not listing['items'] \
            or not isinstance(listing.get('metadata'), dict) or listing['metadata'].get('continue'):
        raise Stop(3, 'precheck: the APIService list failed or is incomplete')
    unavailable = []
    for item in listing['items']:
        name = (item.get('metadata') or {}).get('name') if isinstance(item, dict) else None
        conditions = [c for c in ((item.get('status') or {}).get('conditions') or []) if c.get('type') == 'Available'] \
            if isinstance(name, str) else []
        if len(conditions) != 1:
            raise Stop(3, 'precheck: an APIService has no single Available condition')
        if conditions[0].get('status') == 'True':
            continue
        if name != 'v1beta1.metrics.k8s.io' or conditions[0].get('status') != 'False' \
                or conditions[0].get('reason') != 'MissingEndpoints':
            raise Stop(3, 'precheck: APIService %s is not Available and not the approved case' % name)
        unavailable.append(name)
    say('%d APIServices read; not Available (approved, G2): %s' % (len(listing['items']), ', '.join(unavailable) or 'none'))


def resources_of(doc, gv):
    """The resource list of a discovery document; any missing or malformed field refuses."""
    if not isinstance(doc, dict) or not isinstance(doc.get('resources'), list):
        raise Stop(3, 'precheck: discovery of %s has no resource list' % gv)
    for resource in doc['resources']:
        if not (isinstance(resource, dict) and isinstance(resource.get('name'), str) and resource['name']
                and isinstance(resource.get('namespaced'), bool) and isinstance(resource.get('verbs'), list)):
            raise Stop(3, 'precheck: discovery of %s has a malformed resource entry' % gv)
    return doc['resources']


def enumerate_content():
    """Every namespaced, listable resource type must list empty in one complete page.

    The only exception is metrics.k8s.io/v1beta1: an aggregated API that computes metrics and stores no objects,
    and whose missing endpoints are the reason this namespace cannot finalize. Every other discovery or list
    failure, malformed response or continuation refuses."""
    versions = []
    ok, core = raw('/api/v1')
    if not ok:
        raise Stop(3, 'precheck: discovery of /api/v1 failed')
    versions.append(('v1', '/api/v1', resources_of(core, 'v1')))
    ok, groups = raw('/apis')
    if not ok or not isinstance(groups, dict) or not isinstance(groups.get('groups'), list) or not groups['groups']:
        raise Stop(3, 'precheck: discovery of /apis failed or has no group list')
    skipped = []
    for group in groups['groups']:
        if not isinstance(group, dict) or not isinstance(group.get('versions'), list) or not group['versions']:
            raise Stop(3, 'precheck: /apis has a group without versions')
        for version in group['versions']:
            gv = version.get('groupVersion') if isinstance(version, dict) else None
            if not isinstance(gv, str) or '/' not in gv:
                raise Stop(3, 'precheck: /apis has a malformed groupVersion')
            ok, doc = raw('/apis/' + gv)
            if not ok:
                if gv in ALLOWED_FAILING:
                    skipped.append(gv)
                    continue
                raise Stop(3, 'precheck: discovery of %s failed' % gv)
            versions.append((gv, '/apis/' + gv, resources_of(doc, gv)))
    listed = 0
    for gv, base, resources in versions:
        for resource in resources:
            if not resource['namespaced'] or '/' in resource['name'] or 'list' not in resource['verbs']:
                continue
            ok, items = raw('%s/namespaces/%s/%s?limit=500' % (base, NS, resource['name']))
            if not ok or not isinstance(items, dict) or not isinstance(items.get('items'), list) \
                    or not isinstance(items.get('metadata'), dict):
                raise Stop(3, 'precheck: listing %s %s failed or is malformed' % (gv, resource['name']))
            if items['metadata'].get('continue'):
                raise Stop(3, 'precheck: listing %s %s is paginated; not proved empty' % (gv, resource['name']))
            listed += 1
            left = [item.get('metadata', {}).get('name') if isinstance(item, dict) else '?' for item in items['items']]
            if left:
                raise Stop(3, 'precheck: %s %s still holds %s' % (gv, resource['name'], left))
    say('enumerated %d group versions, %d namespaced resource types listed empty; skipped (failing, allowed, '
        'stores no objects): %s' % (len(versions), listed, ', '.join(skipped) or 'none'))
    if listed == 0:
        raise Stop(3, 'precheck: no resource type was listed')


def finalize(ns):
    body = json.loads(json.dumps(ns))
    body['spec']['finalizers'] = []  # uid and resourceVersion stay as read: the API refuses a changed object
    with tempfile.NamedTemporaryFile('w', dir='/run', prefix='issue124-finalize-', suffix='.json', delete=False) as stream:
        json.dump(body, stream)
        path = stream.name
    try:
        done = subprocess.run([K3S, 'kubectl', 'replace', '--raw', '/api/v1/namespaces/%s/finalize' % NS, '-f', path,
                               '-v=6'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=60, check=False)
    except Exception:
        raise Stop(5, 'finalize call failed or timed out: do not rerun; back checks read-only') from None
    finally:
        os.unlink(path)
    if done.returncode != 0:
        code, reason = answer(done.stderr, 'PUT', '/api/v1/namespaces/%s/finalize' % NS)
        say('finalize refused: HTTP %s, reason %s' % (code or 'unreadable', reason or 'unreadable'))
        if (code, reason) == (409, 'Conflict'):
            raise Conflict()
        raise Stop(5, 'finalize refused or failed, not a 409 Conflict: do not rerun; back checks read-only')
    say('finalize answered')


def gone():
    deadline = time.monotonic() + WAIT
    while True:
        try:
            ns = namespace()
        except Stop:
            raise Stop(8, 'postcheck: namespace lookup failed; not reported as done') from None
        if ns is None:
            say('namespace %s is gone' % NS)
            return
        if ns['metadata'].get('uid') != UID:
            raise Stop(8, 'postcheck: namespace %s has another uid %s now' % (NS, ns['metadata'].get('uid')))
        if time.monotonic() >= deadline:
            raise Stop(8, 'postcheck: namespace %s (uid %s) still present after %d s' % (NS, UID, WAIT))
        time.sleep(min(3, max(0.1, deadline - time.monotonic())))


def arguments(argv):
    global NS, UID
    if len(argv) != 2 or argv[0] not in RUNNER_NAMESPACES or not UUID.fullmatch(argv[1]):
        raise Stop(3, 'usage: NAMESPACE UID (a #124 runner namespace and its gate-packet UID); nothing read')
    NS, UID = argv


def main(argv=None):
    stage = 'precheck'
    try:
        arguments(sys.argv[1:] if argv is None else argv)
        probe()
        for attempt in range(1, CONFLICT_ATTEMPTS + 1):
            stage = 'precheck'
            say('attempt %d of %d' % (attempt, CONFLICT_ATTEMPTS))
            ns = precheck()
            apiservices()
            enumerate_content()
            apiservices()  # #128 review r2: read again right before the PUT; the enumeration can take a while
            stage = 'finalize'
            try:
                finalize(ns)
                break
            except Conflict:
                if attempt == CONFLICT_ATTEMPTS:
                    raise Stop(4, 'finalize refused with 409 Conflict in all %d attempts; nothing changed'
                               % CONFLICT_ATTEMPTS) from None
                say('409 Conflict: nothing changed; every check again from the start in %d s' % CONFLICT_PAUSE)
                time.sleep(CONFLICT_PAUSE)
        gone()
    except Stop as stop:
        say(stop.message)
        say('result rc=%d' % stop.rc)
        return stop.rc
    except Exception:
        rc = 3 if stage == 'precheck' else 5  # Before the finalize call nothing has changed.
        say('unexpected error in %s (no detail printed): do not rerun; back checks read-only' % stage)
        say('result rc=%d' % rc)
        return rc
    say('result rc=0')
    return 0


if __name__ == '__main__':
    sys.exit(main())
