# #124 Removing the chatbot from a running site

This runbook takes a site running the pre-#124 images to the #124 images and research revision `0012_remove_chatbot`, then removes what the runner left behind. Scope: [#124](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124) (PM decision on the patch scope and order, 2026-12-10; review conditions on the B4/B5 design, 2026-12-10).

Roles:
- back writes this runbook; review checks it.
- **Production:** the user's production agent runs it on the node, working from this runbook and the #124 comments, at the user approvals marked below. The agents of this repository have no remote production access.

Order (PM): **⓪ live dump → ① Deployment patch → ② image switch → checks → P read check, no downtime (#128) → ③ stop writes + paired backup + candidate check → GATE → 0012 → resume → ④ cleanup → ⑤ recovery copies deleted after the window ends (own approval).**

**Rehearsal (development VM, December 2026; the VM is retired since then, user decision D5 of 2026-12-11):**
- Rehearsed, each with rc 0: ⓪; ① and ②; R1 and R2 (rollback, then forward again through ① and ②); ③; GATE; 0012; R.
- **④ was not rehearsed.** Production is the first run of every ④ item, including each "immediately before" re-read in it (see ④).
- **P and L (#128) came after the rehearsal, and the rehearsal did not show production's MCS mismatch.** Their first run is in production, where P costs no downtime.

**Scope of ④ (user decision D6, 2026-12-11):** every Codex resource in production goes, `codex-trial` included. No data of them is kept.

## Fixed rules for every step

- `K="/usr/local/bin/k3s kubectl"`, namespace `m2-hosting`. Work files live in one new private directory per run, `W=/root/issue124/<run-id>` (`umask 077`, mode 0700), never inside the repository. Set `umask 077` in the shell **before** any redirect: `render-api-env.sh` sets its own umask, but the file a redirect creates belongs to the calling shell.
- Every read records its exit status separately from what it counts. A failing lookup stops the step; an empty result from a failed command is never "none found".
- Each step's checks are part of the step. If a check fails or a result is unclear: stop, take no recovery action that is not written here, and report the step, command, exit status and the saved output names.
- Messages and issues get names, counts, hashes and pass/fail only. Env values, Secret contents, dumps, archives and private text stay under `$W`.
- Images are referenced only as `name@sha256:<digest>` after import into the node's containerd (`imagePullPolicy: Never`), as in [RELEASE-ROUNDTRIP.md](RELEASE-ROUNDTRIP.md). The api and web release images come from the approved SHA. Keep the current (pre-#124) api and web images and the runner image until ④ closes the rollback window.
- **SELinux ([#128](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/128)).** The production node is SELinux `Enforcing`. The development VM rehearsal did not show the MCS mismatch below, and the first production ③ (run `r202612110254`) was denied every read at ③4.
  - **Why:** on such a node the runtime relabels a volume only for a **read-write** mount, to the mounting Pod's own MCS level. A **read-only** mount keeps the label that the last read-write Pod (the api) left. A Pod with another level is then denied every read, even with the right UID and fsGroup.
  - **So a Pod that mounts an existing volume read-only runs with the level that volume carries,** read right before by **L** (below). That applies to `render-issue124-pod.sh live` and `api_env_patch.py verify-pod`. The Pod shares the api Pod's categories, runs the api image and gets no access the api Pod does not have.
  - **No step mounts `hosting-post-images` read-write except the api itself.** A read-write mount by another Pod would relabel the volume to that Pod's level and take it away from the running api.
  - **Nothing relabels or writes a volume to make a read work:** no `chcon`, no relabelling mount option, no privileged SELinux type.
  - **Every step that mounts an existing volume, checked for this:**
    - **P and ③4:** the live Pod, read-only. It takes the level from L.
    - **0012 step 4:** the verify Pod, read-only. It takes the level from L.
    - **"Incident after 0012":** its new failed-state pair repeats ③4, L included.
    - **Read-write mounts, which need no level:**
      - ③5's candidate Pod: a new, empty volume, relabelled to the Pod's own level;
      - the api after ①, ②, R1/R2, R and an incident switch to the ③ pair: the api's own read-write mount relabels the volume to its level.
    - **Steps that mount no volume:**
      - ⓪1 runs `ls` inside the running api Pod, with its own mount;
      - ⑤'s database check runs inside the serving api Pod;
      - ④ and ⑤ remove node directories as root on the node;
      - every other read uses the API or `psql`.

**L. The image volume's SELinux level (read only, on the node).** Used by P, ③4, 0012 step 4 and "Incident after 0012", each into the directory `$D` it names:
1. `getenforce > $D/getenforce.txt`: it must say `Enforcing`. Anything else stops: this runbook is written for the production node as recorded.
2. The volume:
   - `$K -n m2-hosting get pvc hosting-post-images -o json > $D/pvc.json`. It must be `Bound`, and `.spec.volumeName` names its PV.
   - `$K get pv <that PV> -o json > $D/pv.json`. Its `claimRef.uid` must be the PVC's UID.
   - It has exactly one of `spec.hostPath.path` and `spec.local.path`. A CSI PV stops: this read is for a node directory.
   - The cluster has one node (`$K get nodes -o name`), and the PV's node affinity names it.
3. `realpath -e <path>` must equal the literal path.
4. **No mount at or under it:**
   - read the whole mount table, `findmnt -rn -o TARGET` (rc recorded), into `$D/mounts.txt`;
   - no line may be the path itself, or start with `<path>/`. Compare the literal path and the canonical path from 3; for a local-path directory they are the same.
   - Any such line stops. `find -xdev` (5) would skip a nested filesystem, while the Pod's `tar` and `manifest` cross it, so L would not cover what ③4 reads.
5. `find <path> -xdev -printf '%Z\n' > $D/contexts.txt`, with rc 0. This prints the SELinux context of every entry, the directory itself included; never names or contents.
6. `python3 -I -B backend/ops/issue124_selinux.py level $D/contexts.txt > $D/level.txt`, with rc 0.
   - It prints one level, such as `s0:c734,c826`, only when every entry carries the same `container_file_t` context with two categories.
   - It refuses (rc 1) when the read is empty, SELinux is off (`?`), the type is another one, or two contexts differ. The level is then unclear, and the step stops.
   - Reports may give the level and the line count of `contexts.txt`.

## ⓪ Live dump (read only)

Production: this step needs the user's approval because it reads the live cluster and database, even though it changes nothing. Save every output under `$W/live/`.

0. **Baseline (production):** the runbook is written for the state recorded at the #119 release (2026-11-29 08:11–08:13Z, PM). The look must show all of:
   - main `b326d38` (PR #120) as the api and web `/api/version` / release SHA;
   - research marker `0011_ui_feedback`;
   - the api runtime image `sha256:bc8faf7a851df80ae0629a15068b75032f47e5fac0af229a7c06c552737764a5`, in both the `api` container and the initContainer `runner-pool-input`;
   - the web image `sha256:3e5811856ee6f9c8707f7f058a136046b9db91f01ec62fd7779c961773ffcbba`.
   **Any difference stops the run and is reported:** a different image or marker means a different rollback target and a different 0012 start. The development VM rehearsal reached the same start with its baseline step B0 (images built from `b326d38`, then 0011).
1. Objects:
   - `$K -n m2-hosting get deployment api -o json` → `api-before.json`; the same for `web` → `web-before.json`.
   - `get configmap hosting-config -o json` → `hosting-config.json`.
   - `get pvc,pods -o json` → `m2-objects.json`.
   - Secret **metadata only**: `get secret -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,RV:.metadata.resourceVersion`.
   - **The post-image volume root, names only:** in the running api Pod, the entries directly under `/var/lib/posts/images`, each with whether it is a directory (`lstat`, exact names; never file contents).
     - ③4 accepts only `data`, or `data` and `lost+found`.
     - Anything else, including an empty root, is resolved before ③, not at Q. On the development VM the root was empty, and a fixture upload made `data`.
   - Current api/web Pod `imageID`s.
2. Patch plan (the removal list comes from this output, not from expectation): `RESEARCH_AGENT_API_ENABLE=<the live literal> bash infra/hosting/render-api-env.sh $W/live/api-before.json $W/live/hosting-config.json > $W/live/api-patch.json 2> $W/live/api-patch-summary.json`.
   - **The ConfigMap dump is always passed**, here and to every `verify --expect patch` (`--configmap $W/live/hosting-config.json`). The `render.sh` api template has `envFrom: hosting-config`, and the tool refuses an `envFrom` it cannot check.
   - The summary file keeps the whole summary: the env names, initContainers, volumeMounts and volumes it removes. Never cut it; it fixes the removal list.
   - `REFUSED: …` means the live object has something unreviewed. Stop and send the summary to back; the tool's lists change only through review. Examples:
     - a runner-like name in a shape other than the one the removed writer produced: another volume source, mount path or initContainer mounts;
     - a runner object of an older writer;
     - a Secret or token volume that is not reviewed;
     - a flag that differs;
     - chatbot keys in the `envFrom` ConfigMap.
   - The flag input must equal the live literal. #124 never turns the PAT API on or off.
3. Runner leftovers, names and counts only:
   - namespaces `codex-runner`, `codex-runner-rehearsal`, `runner-control`, `codex-broker` and `codex-trial` (`get ns --ignore-not-found -o json`): each one's **UID** and phase;
   - **per namespace, its whole content, not a fixed kind list:**
     - every namespaced type that supports `list`, from `api-resources --namespaced --verbs=list -o name`;
     - each listed as kind, name and UID (`get <type> -n <ns> -o json`);
     - Events (`events`, `events.events.k8s.io`) are counted only.
     - **Generated objects are compared by count per owner**, because their names and UIDs change between ⓪ and ④: Pods, ReplicaSets, ControllerRevisions, EndpointSlices, Endpoints, CiliumEndpoints, Leases. Everything else is compared by kind, name and UID.
     - A group version whose discovery or listing fails is recorded by name with its error. The gate approves exactly those (see GATE).
   - **`codex-trial` (D6) is treated as a runner namespace.** Wherever this runbook says "runner namespaces", that includes `codex-trial`:
     - it is recorded here, in the gate packet, and read again right before ④3–④5;
     - **nothing of it is kept:** no backup or archive of its database or volumes. Its PostgreSQL is its own (`postgres.codex-trial`, `PARITY.md`), not `m2-hosting`'s;
     - **its storage:** the removed #7 renderer (`infra/codex-trial/render.py`, last at `cba79aa^`) gave its PVCs StorageClass `codex-trial-retain`, a cluster-scoped object with provisioner `rancher.io/local-path` and `reclaimPolicy: Retain`. Its PVs therefore stay after the namespace goes, and each one's backing is a node directory, which deleting the PV does not remove (④4);
     - **the provisioner is not removed:** `local-path` is part of k3s, and other StorageClasses may use it.
   - **Cluster-scoped, by kind and by reference to the runner namespaces, not by name.** A name filter over a few kinds missed the runner's admission policy on the development VM, and it matched other drivers' roles (TopoLVM's `*-runner` ClusterRoles).
     - `get clusterrolebinding -o json`: every binding with a subject in a runner namespace, plus the ClusterRole it binds.
     - **Users of each candidate ClusterRole:** `get rolebinding -A -o json` and `get clusterrolebinding -o json`, every binding whose `roleRef` names it.
       - A ClusterRole is on the list only if every binding that uses it is itself on the list. A RoleBinding in a runner namespace goes with its namespace in ④3.
       - A ClusterRole with any other user is kept, and the packet shows that user.
     - `get validatingadmissionpolicy,validatingadmissionpolicybinding,validatingwebhookconfiguration,mutatingwebhookconfiguration,ciliumclusterwidenetworkpolicy -o json`: every object whose spec names a runner namespace, such as a namespace selector, match resources or a webhook Service.
     - **Admission scope, not only references.** A webhook's backend Service namespace says where it runs, not what it applies to. For each candidate, record its scope:
       - for a policy: its `matchConstraints` and **every** binding whose `policyName` names it, each with its `matchResources`, namespace and object selectors, and `validationActions`;
       - for a webhook configuration: each webhook's `rules`, `namespaceSelector`, `objectSelector` and `failurePolicy`;
       - for a cluster-wide network policy: its endpoint selector.
       - An object is on the list only if that scope selects runner namespaces alone. Any object (or a binding of it) that also applies elsewhere, or whose scope cannot be read as runner-only (an empty selector, for example), is kept and shown apart.
     - Name matches (`runner`, `broker`, `codex`, `issue16`) on `clusterrole,clusterrolebinding` without such a reference are printed **apart, as review candidates**. Review decides each from its source (for example, the repo renderer that wrote it) and its subjects.
     - The gate packet's ④5 is an explicit list of kind and name, each with its reason: subject namespace, reference, or reviewed source. For a ClusterRole the reason includes its users; for an admission or network policy object, its scope. Another component's object is never in it.
   - **Volumes (OpenEBS and any other CSI or static PV):**
     - `get pv -o json`, listing each PV's name, **UID**, `claimRef` namespace/name/**UID**, storageClass, reclaimPolicy, phase, capacity, CSI driver and **`volumeHandle`**. For a PV without CSI, record its `hostPath` or `local` path and the node from its `nodeAffinity` instead;
     - `get storageclass -o json`: each one's name, **UID**, provisioner, reclaimPolicy and default-class annotation (`storageclass.kubernetes.io/is-default-class`). For `codex-trial-retain`, also every PVC and PV anywhere that uses it;
     - `-n openebs get lvmvolumes.local.openebs.io -o json` (names, owner node, size), if that CRD exists;
     - snapshots: `get volumesnapshot -A`, `get volumesnapshotcontent` (driver, deletionPolicy, `volumeSnapshotRef`, `snapshotHandle`) and `-n openebs get lvmsnapshots.local.openebs.io`, each if its CRD exists. Also the node's LVs (`lvs -o vg_name,lv_name,origin,lv_attr`), for the volume groups the OpenEBS StorageClasses name;
     - every Pod in every namespace: the PVCs its volumes name, and **its direct `hostPath` volumes** (path).
     - Each runner-namespace PVC is matched as PVC UID → PV → `volumeHandle` → LVMVolume (or other backing; for local-path, the node directory).
     - **PVs whose `claimRef.namespace` is a runner namespace, in any phase** (`Released` and `Available` included, with or without a PVC now). Each one is either:
       - on the approval list with its PV UID, original claim UID and backing; or
       - shown in the packet as unresolved, and not deleted.
     - **A local-path directory** (a non-CSI PV of a runner namespace) is fixed by identity, on its node:
       - the local-path root for that node, from ConfigMap `kube-system/local-path-config` (`config.json`, `nodePathMap`);
       - `realpath -e` of the root and of the directory must each equal the literal path. That means no symlink in any component;
       - the directory must be a direct child of the root;
       - `stat -c '%d:%i %F %u:%g'` of the directory, and the device of the root (they must be the same filesystem);
       - `findmnt -rn -o TARGET` shows no mount at or under the directory;
       - its size (`du -sx`, never its contents).
       - **No overlap, in either direction:** every other PV's `hostPath`/`local` path, and every Pod's direct `hostPath`, must neither equal the directory, lie inside it, nor contain it.
         - The comparison is made twice, both times both ways: once on the literal paths, and once on canonical paths.
         - **Canonical paths:** for each such path on the same node (the PV's node affinity, or the Pod's `spec.nodeName`), its `realpath -m` is taken on that node. An alias through a symlink then compares as the directory it points to.
         - A path whose canonical form cannot be read, or a consumer whose node cannot be told, stops.
       - Anything else (another root, a link, a mount, an overlap) leaves the directory off the list, shown as unresolved.
     - **A `Delete` PV is deleted, with its backing storage, as soon as its PVC goes**, which happens when its namespace is deleted. It is therefore a cleanup item of namespace deletion itself. A `Retain` PV stays and is deleted explicitly.
     - **Protected objects:** `m2-hosting` and every other namespace that is not a runner namespace (`kube-system`, `cilium-secrets`, `default`, …), with all their PVCs, the PVs those claims are bound to, and those PVs' backing volumes. ⓪ records them as a list (namespace, PVC UID, PV, class, driver, reclaim policy), and this runbook never deletes any of them. The one exception is the namespace of a storage driver installed for the runner (`openebs`), which only ④9 may remove, under its own condition. A PV bound to `m2-hosting` (PostgreSQL data, `hosting-post-images`) is never a candidate.
     - A storage driver (OpenEBS LVM, or any other CSI driver) is removed in ④9 only if no protected object uses it at that time. While a protected PVC or PV of that driver remains, the driver and its StorageClass stay, and the gate shows why.
     - Production ⓪ shows which non-runner namespaces exist. They are protected, not cleaned up. (The development VM's old test namespaces were never part of this runbook.)
   - **API discovery:** `get apiservice -o json`, recording each APIService's name and its `Available` condition (status and reason).
     - A deleted namespace finishes only when every API group can be discovered. While one APIService is unavailable, every namespace deleted in ④3 stays `Terminating`, even after its content is gone.
     - `infra/k3s/PARITY.md` records `v1beta1.metrics.k8s.io` `Available=False (MissingEndpoints)` on both sides (production read 2026-11-01). metrics-server cannot reach the kubelet port, and #13 grants no TCP 10250.
     - **Seen on the development VM:** with that APIService `Available=False`, the deleted namespaces `shell-full` and `shell-pilot` stayed `Terminating` from October 2026 on, with no content left. GATE lists the decisions recorded so far.
   - systemd: `systemctl list-unit-files 'issue16-*'` and `systemctl list-units --all 'issue16-*'` (supply, controller, observer, restore, storage-root timers/services);
   - systemd dependencies: `systemctl show k3s.service -p Requires,After,DropInPaths`, and for each `issue16-*` unit `-p ActiveState,SubState,MainPID,RequiredBy`. The runner installer wrote the drop-in `/etc/systemd/system/k3s.service.d/issue16.conf` (`Requires=` and `After=issue16-restore.service`), and `issue16-restore.service` requires `issue16-storage-root.service`. **Stopping either of those two stops k3s**, because systemd stops a unit when a unit it requires is stopped. Record whether the drop-in is there, its sha256 and its owner/mode (never edited here), and the two units' state. ③ and ④ depend on it.
   - node paths, **sizes only** (`du -sx`, never contents): `/etc/anxious-lookout/issue16`, `/var/lib/anxious-lookout/user-runners`, `/var/lib/anxious-lookout/issue16-d4`, `/var/lib/anxious-lookout/runner-rehearsal`;
   - containerd image refs with the digest each points to (`k3s ctr -n k8s.io images ls`: REF and DIGEST), and the images every workload in every namespace uses. That means the `spec` images of Pods, Deployments, **ReplicaSets** (old ones included), StatefulSets, DaemonSets, Jobs and CronJobs, in containers, initContainers and (Pods) ephemeralContainers, plus Pod `imageID`s. The same applies wherever ④6 reads these again.
     - **Usage is matched by digest, not by ref.** Each `spec` image and `imageID` is resolved to its digest through this listing (a `@sha256:` reference is its own digest). Every ref that points to a used digest counts as used, whatever its tag.
     - The gate packet's ④6 is an explicit list of **ref → digest** pairs: the digests the runner, broker and `codex-trial` workloads use, plus refs of theirs whose digest nothing else uses.
     - Never in ④6: a digest that an api, web or ops object uses, or one of the rollback digests ⓪1 records (the current api and web Pod `imageID`s, which the ③ pair needs) — even when a runner workload also runs it. Any ref pointing to such a digest stays.
4. Database: `$K -n m2-hosting exec -i postgres-0 -c postgres -- psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d hosting < infra/hosting/issue124-removal-plan.sql > $W/live/plan.txt`. This is one read-only transaction. It prints:
   - `marker|`: must be `0011_ui_feedback`; anything else stops;
   - the counts 0012 will remove;
   - the runner schemas and their owners;
   - the three roles with their attributes;
   - **their login members**: these stay after 0012 and are dropped in ④;
   - then, from one SQL statement, lines that start with `reviewed|` or `remaining|`:
     - `object|`: every object in a runner schema. The 11 tables 0012 drops, their indexes and `runner_rollout.move_image(uuid,uuid,jsonb,text)` (matched by OID) are reviewed; anything else would make 0012's `DROP SCHEMA … RESTRICT` fail.
     - `depender|` (always remaining): an object that 0012 does not remove, in any schema, that depends on one it removes. Examples: a foreign key or view on a dropped table, a column default, a function, or a column of a runner type. 0012's RESTRICT drops fail on it.
     - `dep|`: every `pg_shdepend` row on the three roles, per database, role, type, class and object.
     - `acl|`: every privilege the three roles hold (`aclexplode` of table, column, schema, function, type, default and database ACLs), with grant option and grantor. Reviewed are privileges on runner-schema objects or the three dropped tables, plus exactly 0012's revokes:
       - controller and observer: `SELECT` on `auth.accounts`, `UPDATE (updated_at)` on it, `USAGE` on schema `auth`;
       - observer: `SELECT (token_hash, account_id, expires_at)` on `auth.sessions`, `USAGE` on schema `research`.
       Any other privilege or grant option is remaining, even on those objects.
     - Last, `total|remaining|N` and `total|reviewed|N`.
   - Reviewed lines are normal on a runner installation. **0012 refuses while anything remains**, so the plan must end with `total|remaining|0` (that line present, read as a value, never inferred from a grep that finds nothing). Anything remaining is resolved, by review, before the gate. `plan.txt` here is the survey; the gate uses the recount at Q (③6).

## ① Deployment patch, then ② image switch: one window

① and ② run back to back in one work window, web included. Between them, the old web still shows the chatbot button and the patched old API cannot run a chatbot turn: **the button is visible but fails.** That is the state left if the window stops or rolls back to R1 after ①. Announce the window; do not end it between ① and ②.

① (the patch is itself a rollout of the old image on a new spec):
1. `umask 077`. Use the `$W/live/api-patch.json` from ⓪. If ⓪ is older than the window, take a new dump and render again: the patch tests `metadata.uid`, `metadata.resourceVersion` and every array it replaces, and refuses if anything moved.
2. `$K -n m2-hosting patch deployment api --type=json --patch-file $W/live/api-patch.json --dry-run=server -o json > $W/w1/api-dry.json`
   then `python3 -I -B backend/ops/api_env_patch.py verify $W/live/api-before.json $W/w1/api-dry.json --expect patch --enable <flag> --configmap $W/live/hosting-config.json`. It must print `pass: true`; anything else names the unexpected paths, never their values.
3. The same patch without `--dry-run`, then `rollout status deployment/api --timeout=300s`, then dump → `api-patched.json` and `verify` it as in 2 (same `--configmap`).
4. Checks on the **old image, patched spec, 0011**:
   - one Ready api Pod, restarts 0;
   - `/readyz` 200 in the api Pod (`app.probe`); through the gateway, `/api/health` 200 (same handler);
   - a human write: create, then CAS PATCH with `Origin` and `expectedVersion`, a stale version is 409, read back;
   - **PAT, by environment:**
     - production (HTTPS origin, flag `true`): a PAT read and a PAT write succeed;
     - a site with flag `false` (the development VM rehearsal, plain HTTP): `POST /api/research/agent/v1/research_list` is 404.

② immediately after:
1. Import and check the release images (RELEASE-ROUNDTRIP.md).
2. `IMAGE=<new api ref> bash infra/hosting/render-image-patch.sh api` → server dry-run → `verify api-patched.json <dry> --expect image --image <ref>` → apply → `rollout status` → dump `api-new.json` → verify again.
3. The same for `web` with its own image: `verify web-before.json <dry> --expect image --image <web ref>`. The verify accepts only that one image change on `m2-hosting/web`. The web Deployment has no #124 spec change.
4. Checks (new images, still 0011; the image serves 0011 and 0012):
   - `/api/version` shows the release SHA;
   - `/readyz` 200 in the api Pod (`app.probe`); through the gateway, `/api/health` 200 (same handler);
   - removed routes: `$K -n m2-hosting exec deploy/api -- python -B -m ops.issue124_candidate routes` must print `"pass": true`. It runs in the api Pod with that Pod's own settings and needs no database. It checks:
     - every route #124 removed, with the method the pre-#124 app served it on (`REMOVED_ROUTES`, all 25 of b326d38: `codex/status`; the sessions list, create, detail, delete, item, messages, events, interrupt, restore and research-calls routes; the post, document and per-document proposal lists, details and their accept, comparison and discard actions; and `POST /api/internal/research/tools`), answers 404. That holds both through the `app.serve` gate and on the bare app, because the gate answers 404 for all of `/api/internal` and would hide a surviving callback route.
     - The requests go straight into the app with the configured origin's scheme and Host, as the reviewed proxy delivers them, so the app's transport check (AuthTransport) runs unchanged. Plain HTTP to `127.0.0.1:8080` would get 503 on every research path in GitHub OAuth mode.
     - two existing routes answer as controls: `GET …/relation-kinds` 200 and an anonymous `POST …/relations` 401. These prove the requests passed the transport check and reached routing.
     - in the Pod's network namespace, something listens on 8080 and nothing on 8081 (the retired internal listener).
   - the human write as in ①4;
   - PAT as in ①4: production read and write succeed; a flag-`false` site 404;
   - the web root 200 with no chatbot entry (front's check list).

### Rollback while the database is still 0011

The old image accepts only research revision `0011_ui_feedback`, so these exist **only before 0012.** After 0012 there is no image rollback; see "Incident after 0012".

- **R1, old images on the patched spec** (the state after ①): `render-image-patch.sh` with the current-image refs recorded in ⓪, for api and web; `verify --expect image` for each workload; then the ①4 checks.
- **R2, the pre-window spec**:
  1. `python3 -I -B backend/ops/api_env_patch.py restore $W/live/api-before.json <current dump> > $W/r2/restore.json`. The JSON patch tests the current uid and resourceVersion, then puts back the saved pod template exactly: runner initContainer, volumes, env and old image.
  2. Server dry-run, then `verify <current> <dry> --expect restore --original $W/live/api-before.json`, then apply.
  3. Web back with `render-image-patch.sh` and its old ref.
  4. R2 needs what the old spec mounts: Secret `hosting-runner-pool-v2` and the old images. ④ removes them only after 0012.
- **Rehearsed on the development VM:** R1 and R2 for real, the ①4 checks after each, then forward again through ① and ②. All rc 0. In production they run only if needed.

## Restart after a failed ③: a new run from the state ② left (#128)

This applies when an earlier run stopped in ③ **before 0012** and resumed the api (③4's failure branch). Production did exactly that on 2026-12-11, in run `r202612110254`. The new run does not repeat ⓪–②:
- ⓪0 would stop, because the site no longer runs b326d38;
- ① and ② are done.

`$W_P` below is the earlier run's directory. Nothing in it is changed or deleted.

1. **New run-id and a new `$W`**, as in the fixed rules.
2. **Carry the earlier run's ⓪–② evidence, by hash:**
   - In `$W_P`: `find live w1 w2 -type f -print0 | sort -z | xargs -0 sha256sum > $W/carried/from-<earlier run-id>.SHA256SUMS`.
   - Those are every file ⓪, ① and ② wrote. Include any other directory the earlier run used for them, such as `r2/` or ②'s web dumps, and name it in the report.
   - **Never** carry ③'s output (`backup/`, `w3/` and the failed pair).
   - Copy those directories into `$W` (`cp -a`), then in `$W`: `sha256sum -c carried/from-<earlier run-id>.SHA256SUMS`, which must pass for every line.
   - ⓪'s dumps then serve this run as written: ⓪1's refs and dumps for R1/R2, ⓪3's inventory for GATE and ④, and ②'s `$W/w2/api-new.json` for 0012 step 4.
3. **The earlier run's failed ③ files** (its `backup/` and the set-aside failed pair):
   - `sha256sum` each of them into `$W/carried/failed-<earlier run-id>.SHA256SUMS`;
   - they are not copied and never used. They hold pre-0012 data, and ⑤ removes them under its approval.
4. **The site is still in the state ② left** (each read saved under `$W/restart/`):
   - `issue124-removal-plan.sql` as in ⓪4 → `$W/restart/plan.txt`. It must show `marker|0011_ui_feedback` and end in `total|remaining|0`.
   - **api and web Deployments:**
     - the same UIDs as ②'s dumps (`$W/w2/api-new.json` and ②'s web dump);
     - `.spec.template` byte-identical to those dumps' (`jq -S .spec.template` on both sides, then `cmp`). The failed ③ changed only the api's replicas;
     - the api at 1 replica, Ready.
   - **②4's checks, as written:** version, `/readyz` and `/api/health`, removed routes, the human write, PAT and the web root.
   - **The runner writers as the earlier ③1 left them:**
     - `issue16-{controller,observer,supply}` timers and services inactive, except a unit ⓪ recorded as `not-found`/`failed`, which must still read exactly as ③1 describes for it (`issue16-supply` in production);
     - `issue16-restore` and `issue16-storage-root` `active`/`exited`;
     - any runner-control Deployment at 0.
     - ③1 checks them again.
   - Any difference stops. Report it; nothing is adapted on the node.
5. **Then P, and ③ from ③1** with this run's `$W`: a new Q and a new dump.
- **The gate packet names:**
  - both run-ids and the sha256 of both `carried/*.SHA256SUMS` files;
  - that ⓪3's inventory is the earlier run's. The gate inventory is compared with it, and the only explained differences stay ③'s own scale-downs, which the earlier ③1 made and this ③1 confirms.
- Production's decisions G1–G4 stay valid for the new run unless the user changes them.

## P. Read check before ③ (#128; no downtime)

Run after ② and before ③, **while the api serves.** It proves that ③4's read-only Pod can read the image volume on this node, before any writer stops. A failure here costs no downtime. ③ does not start until P passes in the same run.

1. `umask 077`. Record the api Pod's name, UID and restart count (`$K -n m2-hosting get pods -l app=hosting-api -o json`); there is exactly one. Then run L into `$W/pre/`.
2. **The Pod name must be free:** `$K -n m2-hosting get pod issue124-images-live --ignore-not-found -o name` prints nothing, with rc 0. A Pod of that name that P did not create stops P; it is reported, never deleted here.
3. Render and create it:
   - `API_IMAGE=<new api ref> SELINUX_LEVEL="$(cat $W/pre/level.txt)" bash infra/hosting/render-issue124-pod.sh live > $W/pre/pod.yaml`;
   - `$K create -f $W/pre/pod.yaml -o jsonpath='{.metadata.uid}' > $W/pre/pod-uid.txt`. Use `create`, not `apply`: it fails on an existing name. This is **the Pod P created**;
   - `$K -n m2-hosting wait --for=condition=Ready pod/issue124-images-live --timeout=120s`, and its UID is still the recorded one.
   - The Pod runs beside the api Pod on the same node. The claim is `ReadWriteOnce`, which allows several Pods on one node.
4. The ③4 reads, each with rc 0 and every output under `$W/pre/`. Nothing here is a backup.
   - `exec issue124-images-live -- ls -A /var/lib/posts/images > $W/pre/root.txt`: only `data`, or `data` and `lost+found`.
   - `exec … -- python -B -m ops.post_image_inventory > $W/pre/inventory.json`.
   - `exec … -- tar --numeric-owner -C /var/lib/posts/images -cf - data > /dev/null`. tar runs inside the Pod and writes to the exec stream, so it reads every file; the rc is tar's.
   - `exec … -- python -B -m ops.issue124_candidate manifest /var/lib/posts/images/data > $W/pre/manifest.txt`.
   - `exec … -- stat -c '%u:%g %a' /var/lib/posts/images/data > $W/pre/data-dir.txt`.
   - Writes go on meanwhile, so none of these outputs is compared with ③. They show only that the reads work.
5. Delete **the Pod P created**, by its UID: `$K delete --raw /api/v1/namespaces/m2-hosting/pods/issue124-images-live -f -`, with `{"apiVersion":"v1","kind":"DeleteOptions","preconditions":{"uid":"<pod-uid.txt>"}}` on stdin. A conflict stops. Then wait until `get pod issue124-images-live --ignore-not-found` prints nothing.
6. **The api was not touched:**
   - the same api Pod (name and UID as in 1) is Ready, with the same restart count;
   - `/api/health` is 200 through the gateway, and an existing post image is still served;
   - L again, into `$W/pre/after/`, gives the same level: `cmp $W/pre/level.txt $W/pre/after/level.txt`. The read-only mount relabelled nothing.
- **A failure anywhere in P** stops the run before ③. That covers a refusal of L, a Pod that is not Ready, a denied read and any rc ≠ 0. If `$W/pre/pod-uid.txt` holds a UID, delete that Pod as in 5, and only that Pod. Leave the api as it is, and report the step, command, rc and file names.
  - P has no side effects, so it may be run again, for example after a write raced the inventory: each run into a new directory (`$W/pre-2/`, …) in place of `$W/pre/`. Report every run.
- The gate packet shows P's level, the api Pod UID at P and P's pass.

## ③ Stop writes, paired backup, candidate check

Writers stay stopped from the start of ③ until the resume point.

1. **Stop every writer:**
   - runner writers: the batch units, `issue16-{controller,observer,supply}`. Before the first stop, run the stop-path check of ④1.2 on these six. Every unit their `RequiredBy`/`RequisiteOf`/`BoundBy`/`ConsistsOf`/`PropagatesStopTo` name must be one of the six; anything else, or a failed read, stops. Then `systemctl stop` their timers, then their services. Then `systemctl is-active` reports `inactive` for those six, including `issue16-controller.timer` and `issue16-controller.service`.
     - **A unit already gone (#128 review).** ⓪ may record one of the six as `LoadState=not-found` with `ActiveState=failed`. In production run `r202612110254` that was `issue16-supply`: its file is gone, and systemd keeps only the failed state.
       - Such a unit is not stopped. In its place, read now: `systemctl show <unit> -p LoadState,ActiveState,MainPID,ControlPID,FragmentPath,TasksCurrent`, and `systemctl list-unit-files <unit>`.
       - It passes only if all of these hold: the same name as ⓪; `not-found` and `failed`; `MainPID=0` and `ControlPID=0`; an empty `FragmentPath`; `TasksCurrent` not a positive number; and no unit file listed. Then nothing of it runs and nothing can start it.
       - Its `is-active` stays `failed`. Every other unit of the six still has to read `inactive`.
       - **This applies only to a unit ⓪ recorded so.** Any other state, a unit ⓪ saw differently, or a failed read stops, as before.
     - **Never stop `issue16-restore.service` or `issue16-storage-root.service` here.** While ⓪ shows k3s requiring restore, stopping either one stops k3s, and with it PostgreSQL and the site.
     - They are not writers. They are boot-order oneshots (`RemainAfterExit=yes`) that ran before k3s started, and the restore container has `--network=none`. ③ records them as `active`/`exited` with `MainPID=0`; any other state stops.
     - All units stay installed until ④1.
   - Any runner-control Deployment from ⓪: `scale --replicas=0`.
   - Site writes: `$K -n m2-hosting scale deployment api --replicas=0`, then wait until no `app=hosting-api` Pod remains. The web stays up and shows that the API is unavailable; announce this.
   - Drained: in `postgres-0`, `SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()` is 0. Repeat after 30 s. Record the time as **Q**.
2. **DB dump:** `bash infra/hosting/db-backup.sh k3s $W/backup/db.dump` (full database, `--no-owner --no-privileges`, checksum file).
3. **Row digests and row keys at Q.** In `postgres-0`, `psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d hosting`:
   - with `infra/hosting/issue124-table-hashes.sql` → `$W/backup/rows-live.txt`: one line per table (`schema.table|rows|md5`);
   - with `infra/hosting/issue124-row-keys.sql` → `$W/backup/row-keys-Q.txt`: one line per row (`schema.table|key md5|row md5`), the base for a loss review after R.
4. **Image copy at Q.** The boundary is the data directory `/var/lib/posts/images/data` (`POST_IMAGE_ROOT`), not the volume root. The root belongs to the volume (`root:10001`, setgid via fsGroup) and is never archived or restored.
   0. L into `$W/backup/selinux/`. The api has been at 0 replicas since ③1, so the label is the one its last Pod left. It differs from P's level only if the api Pod was replaced between P and ③1; record both.
   1. The Pod name is free, as in P2. Then `API_IMAGE=<new api ref> SELINUX_LEVEL="$(cat $W/backup/selinux/level.txt)" bash infra/hosting/render-issue124-pod.sh live | $K create -f - -o jsonpath='{.metadata.uid}' > $W/backup/live-pod-uid.txt`, then wait for Ready.
      - The Pod mounts `hosting-post-images` read-only, with the volume's level (#128).
      - Every later "delete the Pod" in ③4 deletes this UID only, as in P5.
   2. Volume root entries: `exec issue124-images-live -- ls -A /var/lib/posts/images`. They must be only `data`, or `data` and `lost+found`. Anything else stops: the boundary is not the reviewed one.
   3. `exec … -- python -B -m ops.post_image_inventory > $W/backup/inventory.json`. Any missing or corrupt bytes fail here.
   4. `exec … -- tar --numeric-owner -C /var/lib/posts/images -cf - data > $W/backup/images.tar`. The archive holds the data directory and everything under it: retained files and tombstones.
   5. `exec … -- python -B -m ops.issue124_candidate manifest /var/lib/posts/images/data > $W/backup/manifest-live.txt`. This is one process, with no pipeline that could hide a failure. Each line is path, type, uid:gid, mode, size, and sha256 for files (or the target for links). The data directory's own owner and mode: `exec … -- stat -c '%u:%g %a' /var/lib/posts/images/data > $W/backup/data-dir-live.txt`.
   6. `sha256sum` of every backup file → `$W/backup/SHA256SUMS`. Delete the Pod (the UID in `live-pod-uid.txt`).
   - **A failure in 0, 1, 2, 3 or 4 invalidates the whole pair.** Never keep a DB-only or images-only backup as the recovery point.
     - **Only in this ③, before 0012** (the database still at 0011): ③ ends before the GATE, so nothing irreversible has run.
       - Delete the Pod this step created. Move this run's partial outputs aside (for example `$W/w3/failed-pair/`); never use them, and delete nothing.
       - Resume the api: `scale deployment api --replicas=1`, then the ②4 checks. The runner writers stay stopped.
       - Report. A new run starts with "Restart after a failed ③", then P. This is what production did on 2026-12-11 (#128).
     - **Never in "Incident after 0012".** That section reuses ③2–4 with its own failure rule: writes stay stopped.
5. **Candidate pair (writers still stopped):**
   - DB: `createdb restore_124_<run-id>` in `postgres-0`, then `pg_restore -U postgres -d restore_124_<run-id> --no-owner --no-privileges --exit-on-error --single-transaction < db.dump`.
   - Row digests of the candidate **before** grants are reapplied (that step revokes sessions): `rows-candidate.txt` must equal `rows-live.txt`.
   - New PVC `hosting-post-images-restore-<run-id>` with the same storageClass and size as `hosting-post-images` (from ⓪).
   - `API_IMAGE=… CANDIDATE_PVC=… bash infra/hosting/render-issue124-pod.sh candidate | $K apply -f -`.
   - Unpack into the new volume: `exec -i issue124-images-candidate -- tar --numeric-owner -xpf - -C /var/lib/posts/images < images.tar`. This creates `data` under the candidate volume's own root and never touches that root's owner, mode or times.
   - `manifest /var/lib/posts/images/data` in the candidate Pod must equal `manifest-live.txt` byte for byte, and the data directory's `stat` line must equal the live one.
   - Copy `inventory.json` to the Pod's `/tmp`, then `exec … -- python -B -m ops.issue124_candidate check --database restore_124_<run-id> --marker 0011_ui_feedback --inventory /tmp/inventory.json --confirm-isolated-candidate`. This runs the existing `restore_candidate` (reviewed grants), then, **as the API role**, checks the schema, readiness and the image inventory against the copy. It must print `"pass": true`.
   - Keep the candidate DB, PVC and Pod spec until the recovery window ends (⑤). They are the restore target if 0012 goes wrong.
   - **Record their identity for ⑤:**
     - the candidate database's name and OID (`pg_database`);
     - the candidate PVC's UID, its PV's name and UID, reclaim policy, and backing (CSI driver and `volumeHandle`; or, for a local path, its node and the values of ⓪3's local-path identity checks: root, canonical path, `device:inode`, file type and owner);
     - the candidate Pod's name and UID;
     - `$W/backup/SHA256SUMS` with its own sha256;
     - every place a copy of `$W/backup` was made, with its path and hashes.
   - The pair passes only when DB and images both pass. An incident switch moves both together (POSTS.md "Isolated restore before cutover"). Never mix generations.
6. **Removal plan at Q:** `issue124-removal-plan.sql` again (as ⓪4) → `$W/backup/plan-Q.txt`. Writers are stopped, so this is what 0012 will remove. The gate shows it.

## GATE: one approval for every irreversible item

Production stops here for one approval from the user. The packet shows real names and counts from ⓪ and ③, not expectations:
- the backup identity: run-id, Q, `SHA256SUMS`, the candidate pass line;
- from `plan-Q.txt` (③6), its sha256 included:
  - the 0012 counts;
  - the runner schemas and roles;
  - the login members;
  - the classified objects, dependencies and privileges, ending in **`total|remaining|0`**;
- every ✗ item in ④ with its name and count or size. That includes each `Delete` PV that namespace deletion removes with its backing volume, shown as PVC UID → PV → `volumeHandle` → backing.
- **Each ④3 namespace's whole deletion scope:**
  - its UID;
  - **the gate inventory:** its content listed again as in ⓪3 when the packet is made, after ③.
    - It is shown with its difference from ⓪3. The only explained differences are ③'s own scale-downs: a runner-control Deployment at 0 replicas, and its Pods gone.
    - Any other difference is shown for the user's decision.
    - This gate inventory, not ⓪3's, is what ④3 compares against.
  - every PV whose claim is in it, in any phase, with PV UID, claim UID, reclaim policy and backing;
  - the group versions whose listing failed. Only those may fail when ④3 reads again.
- `codex-trial` (D6), as one ✗ item with its parts:
  - its namespace scope as above;
  - each PV (`Retain`, UID) → node directory, with:
    - its node and local-path root;
    - the canonical path;
    - `device:inode`;
    - size;
    - the no-overlap and no-mount result.
  - StorageClass `codex-trial-retain`: UID, provisioner, reclaim policy, default-class annotation and users;
  - its database, which goes with its volume;
  - the line "nothing kept (D6)".
- **Unresolved items:** anything ⓪3 could not place on a list. Examples: a runner-namespace PV with an unclear backing, a directory that failed the identity or overlap checks, or a StorageClass with another user. Each is shown apart, and is not deleted.
- ④5 and ④6 as explicit lists from ⓪3 (kind and name with users or scope; image ref → digest), never as a name search. Name matches that are not on the list are shown apart as not approved.
- ④7's node paths with their sizes, and for a mounted path the G3 table (④7). Since G5 (#130) that table comes from `issue124_g3_mounts.py table` and is shown to the user again right before ④7 runs: the self-bind, and per loop device its upper and lower mount IDs with parents, target, peer group, backing file (by `device:inode`) and AUTOCLEAR. ④7 removes only what that table shows.
- every APIService ⓪3 found not `Available`, with its reason. ④3 cannot finish while one is.
  - **Seen on the development VM:** while `v1beta1.metrics.k8s.io` was `Available=False (MissingEndpoints)`, deleted namespaces stayed `Terminating` with no content left (`shell-full` and `shell-pilot`, from October 2026). Production records the same APIService state (`PARITY.md`, 2026-11-01).
  - **How ④3's namespaces may finish is a user decision at the production gate.** This runbook does not choose it, and whatever is chosen runs only as the user decides.
  - Recorded so far:
    - [#13](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/13): no TCP 10250 grant to the pod network (`infra/k3s/README.md`, `PARITY.md` "Must match"). Opening it conflicts with that decision.
    - [#61](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/61) option 1 (user decision of 2026-11-02): finalize one namespace only once its content is proven gone, pinned to its UID (`issue61/w1c-finalize-ns.py`).
    - Neither has been run in production for ④3. Whether and how either applies there is the user's decision at that gate.
  - **Production decision G2** (2026-12-11, run `r202612110254`, [#124 comment](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124#issuecomment-7610208867)):
    - The ④3 namespaces are deleted while `v1beta1.metrics.k8s.io` is `Available=False (MissingEndpoints)`.
    - They finish by #61 option 1: a namespace is finalized only once its content is proven gone again, pinned to its UID. That is ④3's last step.
    - The exception is exactly `v1beta1.metrics.k8s.io` with `Available=False` and reason `MissingEndpoints`. Another status or reason for it, or another APIService that is not `Available`, stops. The same rule holds before ④3's DELETE and in the finalize tool.
    - The tool G2 names, `w1c-finalize-ns.py` of b326d38, fixed the development VM's namespace name and UID in its source. This runbook runs it as `backend/ops/issue124_finalize_ns.py`, which takes the name and UID as arguments and is otherwise the same (#128).
    - G2 stays valid for a new run until the user changes it.

Nothing in 0012 or in ④'s ✗ items runs without this approval. An item that appears later and is not in the packet needs a new approval.

## 0012 and resume

1. **Recount right before the Job:** `issue124-removal-plan.sql` → `$W/m/plan-pre.txt`. It must be **byte-identical** to `plan-Q.txt` (`cmp`). Any difference stops: what 0012 would remove is no longer what was approved.
2. `REVISION=0012_remove_chatbot API_IMAGE=<new api ref> bash infra/hosting/render-migration.sh | $K apply -f -`. Job `research-alembic-0012`, ops credentials, `lock_timeout` 10 s, one transaction.
   - Wait for completion.
   - The Job log line `0012_remove_chatbot removed: …` must match the `plan-Q.txt` counts.
   - A failed Job changed nothing (the transaction rolls back): stop and report. The writers are still stopped and the pair is intact.
3. Read only: the marker is `0012_remove_chatbot`, the runner schemas and the three roles are absent, and `post_markdown_backups` has no `post_proposals` row.
4. **Verify before writes resume.** api is still at 0 replicas, so nothing has written since Q.
   1. L into `$W/m/selinux/`, then `python3 -I -B backend/ops/api_env_patch.py verify-pod $W/w2/api-new.json --selinux-level "$(cat $W/m/selinux/level.txt)" > $W/m/verify-pod.json`.
      - This is the api Deployment's own patched template, with the same image, env, Secrets and probes.
      - The Pod is labelled `app=hosting-ops`, so the reviewed PostgreSQL ingress admits it and the `hosting-api` Service does not select it.
      - Its one PVC, `hosting-post-images`, is read-only, and the Pod runs with the level the volume carries (#128). The tool refuses a template that mounts any other claim or sets SELinux options of its own.
      - `restartPolicy: Never`, and it stops after one hour.
   2. **Create it:**
      - the name `issue124-verify` must be free, as in P2;
      - `$K create -f $W/m/verify-pod.json -o jsonpath='{.metadata.uid}' > $W/m/verify-pod-uid.txt`;
      - wait for Ready. Readiness requires the 0012 schema: the image serves 0011 and 0012, and `/readyz` checks the marker.
   3. `$K cp` the ③ `inventory.json` to its `/tmp`, then `exec issue124-verify -- python -B -m ops.issue124_candidate verify-live --marker 0012_remove_chatbot --inventory /tmp/inventory.json --release <release SHA>`. As the API role it checks the schema, readiness and the image inventory. Over the Pod's own port (plain HTTP; both paths are outside the transport check) it checks `/readyz` 200 and `/api/version` = the release. Then it runs the `routes` check of ②4 in this Pod: removed routes 404 with their old methods, controls, and no 8081 listener. It must print `"pass": true`.
   4. Delete the Pod by the UID in `verify-pod-uid.txt`, as in P5.
   - A failure here is **before R**: switch to the ③ pair (below). Nothing was written.
     - **Except a failure of L itself, or a verify Pod denied the volume** (a read error, not a check's result). That says nothing about 0012.
     - Then stop with the api at 0, keep every output, report, and let the user choose between the switch and a fix (#128).
5. **Resume point R:** `scale deployment api --replicas=1`. Writes resume when that Pod is Ready. Record R. Then check at once:
   - readiness: through the gateway `/api/health` 200 (the same handler as `/readyz`; the gateway sends only `/api` and `/api/…` to api, so `/readyz` through it reaches web), and `/readyz` 200 in the serving api Pod (`python -B -m app.probe /readyz`);
   - the ② checks, the routes check in the serving api Pod;
   - an existing post image still served.
   If a check fails, scale api to 0 again, which stops writes, and go to "Incident after 0012".
6. Runner writers stay stopped. ④ removes them.

### Incident after 0012

- **Before R** (writers never resumed): switch to the ③ candidate pair as one unit (POSTS.md). The site returns to its state at Q at 0011. The old images can serve it, and nothing written by users is lost.
- **After R:**
  1. Scale api to 0 and drain again as in ③1. Record the time.
  2. Take a new full pair of the failed state with ③2–4 into a new `$W` (`row-keys`, `manifest`, `inventory` included; ③4 with its L read, since the api Pod after R left a new level). Never overwrite.
     - **If any part of this pair fails** (L included), the api stays at 0, so writes stay stopped. ③4's resume branch does not apply here: it is for the database at 0011 only.
     - Delete only the Pod this step created, keep every output, report, and wait for the user's decision.
  3. Compute what the switch would lose. These are counts and names only, and no timestamp is assumed:
     - rows: `python3 -I -B backend/ops/issue124_candidate.py rowdiff $W_Q/backup/row-keys-Q.txt $W_F/backup/row-keys-Q.txt`. This gives rows added, removed or changed per table, by primary key. 0012's own removals are known from `plan-Q.txt` and are expected.
     - files: `diff` of the two `manifest-live.txt`;
     - images: the inventory difference, as image IDs that are added or gone.
  4. The user decides before anything switches. The ③ pair is switched as one unit (DB and PVC together, POSTS.md), and never one without the other.
  - Changes made after R are **not merged automatically**. PM and the user decide which to re-enter by hand, and participants are told which window was lost. The failed-state pair is kept.

## ④ Cleanup (after R; ✗ = irreversible, needs the gate)

Each ✗ item shows its ⓪ name and count in the gate packet.

**First run is production.** ④ was not rehearsed on the development VM (see "Rehearsal" at the top), so none of these items, and none of their "immediately before" re-reads, has run anywhere before.
- Read each re-read's output whole before the action it guards.
- Anything the text here does not decide clearly stops the item, per the fixed rules: an unexpected shape, an empty or extra field, or a lookup that answers differently than described.
- Report what was seen. Do not adapt the step on the node.

Run them in this order:
1. ✗ The `issue16-*` units and their unit files (the batch units are stopped since ③). k3s stays up throughout, in this order:
   1. **The drop-in now against ⓪, always.** Read whether `/etc/systemd/system/k3s.service.d/issue16.conf` exists now, and its sha256. That must equal what ⓪ recorded: absent then and absent now, or present then and present now with the same sha256. Any difference, or a failed read, stops.
      - If present, remove it and run `systemctl daemon-reload`.
      - Either way, `systemctl show k3s.service -p Requires,DropInPaths` must not name `issue16-restore.service` or the drop-in, and k3s must be `active`.
   2. **No stop path to anything outside the set, read now, before any stop.** systemd carries a stop to a unit that names the stopped unit in `Requires=`, `Requisite=`, `BindsTo=` or `PartOf=`. It also carries a stop along `PropagatesStopTo=` set on the stopped unit, or `StopPropagatedFrom=` set on the other unit; systemd stores both as the stopped unit's `PropagatesStopTo`. For each `issue16-*` unit from ⓪, read `systemctl show <unit> -p RequiredBy,RequisiteOf,BoundBy,ConsistsOf,PropagatesStopTo`.
      - Every unit those properties name must itself be an `issue16-*` unit from the ⓪ list. Then a stop stays inside the set, at any depth.
      - Any other unit (`k3s.service`, `docker.service`, …), a unit not in the ⓪ list, or a failed read stops before any unit is touched. This holds whatever item 1 found: a requirement from somewhere other than the drop-in stops here too.
      - Record k3s's `MainPID`.
   3. Disable and stop all `issue16-*` units. k3s is `active` with the same `MainPID` after each stop, and the node is still Ready.
      - **A unit ⓪ recorded as `not-found`/`failed`** (③1) has no file to disable and nothing to stop. Read it again exactly as ③1 describes; it must still pass. Then leave it to 4, where `reset-failed` clears it by name.
   4. Still before the files go, the units are loaded: `systemctl is-failed` on each ⓪ `issue16-*` unit. Only for the ones that report `failed`, run `systemctl reset-failed <those names>`. Never run it without names: that would clear every other unit's failed state and restart counters on the host. After the files are removed and `daemon-reload` has run, an inactive unit is unloaded and naming it would fail.
   5. Remove the unit files and run `daemon-reload`. `list-unit-files 'issue16-*'` must be empty.
   - A unit removed while the drop-in remains would leave k3s requiring a missing unit, and k3s would then fail to start at the next boot.
2. ✗ Drop the runner **login** roles from ⓪4. After 0012 they have no membership. `DROP ROLE` refuses if anything still depends on them.
3. ✗ Delete the runner namespaces from ⓪3 (`codex-runner`, `codex-runner-rehearsal`, `runner-control`, `codex-broker`, `codex-trial`, whichever exist). For `codex-trial` its Pods, database and PVCs go with it, and nothing is kept (D6). **Immediately before**, read again and compare with the gate packet:
   - every APIService is `Available=True` now (`get apiservice`). If one is not, a namespace deleted now would stay `Terminating` (see ⓪3 and GATE). Stop here, before any namespace is deleted, unless the gate packet holds the user's decision for exactly the APIServices unavailable now. Then follow that decision, and nothing else. In production that is G2: `v1beta1.metrics.k8s.io` alone may be unavailable, and only as `Available=False` with reason `MissingEndpoints`; any other status or reason, or any other APIService not `Available`, stops. `issue124_finalize_ns.py` applies the same rule before its PUT;
   - **the namespace's UID** equals the packet's;
   - **its whole content, listed again as in ⓪3,** against the packet's gate inventory (taken after ③, so ③'s scale-downs are already in it):
     - the same kinds, names and UIDs;
     - generated kinds with the same count per owner;
     - nothing new: no new Secret, workload or kind;
     - only the group versions the gate approved may fail to list;
   - **every PV bound to a claim in it, whatever its reclaim policy, is on the approval list with the same PV UID and claim UID.** Namespace deletion removes a `Delete` PV with its volume at once, so a PV that is unapproved or unresolved stops the deletion of this namespace. It does not merely drop out of ④4;
   - each PVC's UID → PV → reclaimPolicy → `volumeHandle` → LVMVolume (or other backing);
   - every Pod in every namespace that mounts one of those PVCs: only Pods of the namespace being deleted;
   - that no `m2-hosting` claim or PV appears in the list.
   Any difference, or a failed lookup, stops. A `Delete` PV and its backing volume go with the namespace, which is why they are in the packet.
   - **Then delete it with the UID as a precondition:** `$K delete --raw /api/v1/namespaces/<ns> -f -`, with `{"apiVersion":"v1","kind":"DeleteOptions","preconditions":{"uid":"<packet UID>"}}` on stdin. A conflict means it is not the approved namespace: stop.
   - **Then let it finish, per the user's decision in the gate packet.** In production that is G2, #61 option 1:
     - wait until the namespace is `Terminating` with `NamespaceContentRemaining=False`;
     - then, as root on the node: `python3 -I -B backend/ops/issue124_finalize_ns.py <ns> <packet UID>`.
     - **Before any change, the tool checks:**
       - the name and UID;
       - `Terminating` with only the `kubernetes` finalizer;
       - the content conditions;
       - a discovery failure naming `metrics.k8s.io/v1beta1` alone;
       - a non-empty `resourceVersion`, so the finalize call stays conditional;
       - the APIServices against G2's exact rule (above), read before the enumeration and again right before the call;
       - every listable namespaced type in every group version listing empty. Only `metrics.k8s.io/v1beta1` may fail to list.
     - It then sends the finalize call with the object as read (UID and resourceVersion), and waits up to 60 s for the namespace to be gone.
     - **Reading the call's answer (#130):**
       - Before the precheck, a read-only probe must read back an absent namespace as HTTP 404 `NotFound`. Otherwise the tool cannot tell a conflict apart and refuses (rc 3).
       - If the call is refused, the tool prints the HTTP status and the Status reason only, never the message or the body.
       - **Exactly HTTP 409 with reason `Conflict`:** the API server refused the call's precondition, so nothing was written (PM decision 2026-12-12). The namespace controller can update the namespace's status while the tool enumerates; production's `codex-broker` stopped on this, most likely. The tool waits 10 s, then starts again with every check above from the beginning. At most 3 finalize calls in one run.
     - **Exit codes:**
       - rc 0: finalized and gone;
       - rc 3: the probe or a check refused, in any attempt; nothing changed. Read why, and stop this namespace. A content condition that is still settling (as with `codex-runner` in production) may be read again and the tool run again;
       - rc 4: every call answered 409 `Conflict`; nothing changed. Stop this namespace and report;
       - rc 5 (any other refusal, or an answer that cannot be read) or rc 8: do not rerun. Stop and report.
     - A namespace that finishes by itself (every APIService `Available`) needs no finalize.
   - **Resuming after an rc 5 from the tool before #130** (production, run `r202612111450`: `codex-broker`, 2026-12-12). That call printed no HTTP answer. Its namespace is resumed only when these reads, saved under `$W/d4/resume-<ns>/`, show that the call changed nothing (`mkdir -p` that directory first):
     1. `$K get namespace <ns> -o json`, then:
        - the same name, and the packet's UID;
        - `status.phase` `Terminating` with a `deletionTimestamp`;
        - `spec.finalizers` exactly `["kubernetes"]`. A finalize that had been applied would have emptied it, and the namespace would be gone.
     2. The tool on the node is #130's: `sha256sum` of `backend/ops/issue124_finalize_ns.py` equals the hash in the merge's review message.
     3. Then run it as above. Its own checks (content, APIServices, enumeration) decide the rest, and its exit codes apply.
     - Anything else stops: the namespace absent, another UID, another phase or finalizer list, or a failed read. Report it; do not finalize by another way.
     - **Then continue in order. Done steps are not repeated:**
       - ④1–④2;
       - ④3's `codex-runner` and `runner-control`;
       - ④7's two paths without a mount, if already removed.
     - **Next:**
       - ④3 `codex-trial`, from its "Immediately before" reads;
       - ④4–④6 as written;
       - ④7, its not-yet-removed paths, and `user-runners` by G5 (below).
4. ✗ After that, delete exactly the PVs on the packet's list (the `Retain` PVs whose claim was in a ④3 namespace), and their backing volumes. Check each one again first:
   - its UID is the packet's PV UID;
   - its current reclaim policy, storageClass, node (node affinity) and source equal the packet's. The source is its `hostPath`/`local` path, or its CSI driver and `volumeHandle`. So a changed link or policy under the same UID stops;
   - it is `Released` (or `Available`) with the recorded claim UID;
   - no PVC or Pod anywhere refers to it;
   - it is not claimed from `m2-hosting`.
   Then delete it with `$K delete --raw /api/v1/persistentvolumes/<pv> -f -`, sending its UID as `preconditions.uid` on stdin. A conflict stops.
   - **A local-path PV (`codex-trial-retain`):** its backing is the node directory the packet fixed, and deleting the PV leaves it. Its identity is re-checked twice, with every ⓪3 check:
     - **before the PV delete;**
     - **right before the directory is removed.**
   - **The checks each time:**
     - the node's local-path root unchanged;
     - `realpath -e` equal to the literal path for both root and directory;
     - a direct child of the root;
     - the same `device:inode`, file type and owner as the packet;
     - no mount at or under it;
     - no overlap, either way, with any other PV's path or any Pod's direct `hostPath`, read now across all namespaces. This is compared on literal and on canonical paths, as in ⓪3.
   - Then remove it, without copying (D6): `rm -rf --one-file-system -- <canonical path>`, as root on that node.
   - Any difference, or a failed read, stops. A directory left that way is reported, not removed.
5. ✗ Delete exactly the cluster-scoped objects on the gate packet's ④5 list (RBAC, admission policies and their bindings, webhooks, cluster-wide network policies, and StorageClass `codex-trial-retain`), and nothing else.
   - **StorageClass `codex-trial-retain`:**
     - it is on the list only if ⓪3 found:
       - no user of it outside `codex-trial`;
       - provisioner `rancher.io/local-path` and `Retain`;
       - that it is not the default class.
     - It is deleted only after ④4, when no PVC or PV anywhere uses it any more.
   - **Name-only RBAC pairs (production decision G4**, 2026-12-11, [#124 comment](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124#issuecomment-7610208867)**):**
     - Each pair is a ClusterRole and the ClusterRoleBinding of the same name: `codex-runner-preparer`, `runner-pool-api`, `runner-pool-observer`, `runner-pool-supply` and `runner-web-namespace`.
     - ⓪3 found them by name only, which would make them review candidates (⓪3). The user's decision takes the place of review here, so the five pairs are on the ④5 list.
     - As recorded for G4:
       - four pairs have empty `rules` and `subjects`;
       - `runner-pool-api` grants to ServiceAccount `m2-hosting/hosting` only `get` on `namespaces/codex-runner`.
     - **Immediately before**, each must still match that record:
       - the same rules and subjects (empty for the four);
       - each binding's `roleRef` names its own ClusterRole;
       - no other RoleBinding or ClusterRoleBinding names the ClusterRole.
     - Each is deleted with its UID as `preconditions.uid`, the binding first. A difference stops that pair, and only that pair.

   **Immediately before**, read each one again by kind and name, with what the packet gives as its reason:
   - binding subjects, or the runner namespace its spec names;
   - for a ClusterRole, every RoleBinding and ClusterRoleBinding whose `roleRef` names it;
   - for a policy or webhook, its scope and every binding of the policy;
   - for the StorageClass:
     - its UID, provisioner and reclaim policy equal the packet's;
     - the default-class annotation is not `true`;
     - no PVC or PV uses it.

   Each object is deleted with its UID as `preconditions.uid` (`$K delete --raw <path> -f -`, the body on stdin). A conflict stops.
   - A missing object, a changed reference, a new user or binding not on the list, a scope that now also selects something outside the runner namespaces, or a failed lookup stops this item.
   - An object found now that is not on the list is reported, not deleted. It needs a new approval.
6. ✗ Delete Secret `hosting-runner-pool-v2` and exactly the image refs on the gate packet's ④6 list. **Immediately before**, read the ref → digest listing and the images every workload uses, as in ⓪3. A ref stops (it is not deleted) if:
   - it now points to another digest than the packet's;
   - its digest is a rollback digest from ⓪1, or is used by an api, web or ops object;
   - any Pod `imageID` or workload image outside the ④3 namespaces resolves to its digest, through any ref or tag;
   - or the lookup fails.
   This ends R2, which is already impossible after 0012.
7. ✗ Node paths from ⓪3. They hold per-user runner homes and may hold personal credentials. They are deleted without copying (D6: no data is kept). Never send their contents anywhere.
   - **Reads used below, each with its rc recorded; a failed read stops:**
     - **the mount table:** `findmnt -rn -o TARGET,SOURCE,FSTYPE`, whole. **Filtered to a path** means the lines whose target is the path or starts with `<path>/`. `findmnt -R <path>` alone misses mounts under a path that is not itself a mount;
     - **the consumer check**, as ⓪3's overlap check:
       - no PV's `hostPath`/`local` path and no Pod's direct `hostPath`, in any namespace, equals the path, lies inside it or contains it;
       - compared on literal and on canonical paths, both ways.
   - **A path with no mount at or under it** (the mount table filtered to it is empty), **except `/var/lib/anxious-lookout/user-runners`**:
     - `realpath -e` equals the literal path, and the consumer check passes;
     - then `rm -rf --one-file-system -- <path>`, as root.
   - **`/var/lib/anxious-lookout/user-runners` always goes by G5 below, whatever the mount table shows now** (#130 review). Its loop devices can be attached with no mount, and `findmnt` would not show them. Any other mounted path stops.
   - **`/var/lib/anxious-lookout/user-runners` (production decisions G3**, 2026-12-11, [#124 comment](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124#issuecomment-7610208867)**, and G5**, 2026-12-12, [#124 comment](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124#issuecomment-7644883209)**; procedure #130):**
     - **The production shape:**
       - The path is bind-mounted onto itself (`shared:1`).
       - Under it are 16 loop devices, ext4, all AUTOCLEAR 1, and **each is mounted twice**:
         - one entry hangs under the self-bind (the "upper");
         - its propagated copy hangs under the self-bind's parent, hidden by the bind (the "lower"), in the same peer group (`shared:N`).
       - `losetup` prints BACK-FILE relative to the container that attached the device (`/<id>/native.ext4`). A backing file is therefore matched by `BACK-MAJ:MIN` and `BACK-INO` against `<path>/<id>/{control,native}.ext4` on the host, never by name.
       - G3's table (one mount per device) does not fit this, so G5 held the path back until this procedure.
     - **The tool**, as root on the node: `python3 -I -B backend/ops/issue124_g3_mounts.py`. It changes nothing. Each run reads the live state itself and keeps its raw reads in a new directory:
       - `/proc/self/mountinfo`;
       - `losetup -l -n --raw -O NAME,MAJ:MIN,BACK-MAJ:MIN,BACK-INO,AUTOCLEAR` (`-r` would be `--read-only`, refused in list mode: #134);
       - the mountinfo of every other mount namespace.
       - rc 0 is a pass, rc 1 a refusal with its reason, rc 2 a failed read. Anything but 0 stops.
       - **"Of the tree"** means a mount of a table loop device, or a mount of the self-bind's filesystem (same MAJ:MIN) whose root is the self-bind's root or lies under it: another view of the same files.
     - **1. Preconditions, read now:**
       - ④3 and ④4 have finished;
       - the `issue16-*` units are gone (④1);
       - the consumer check passes for the path.
       - **The namespaces can be listed:** `… issue124_g3_mounts.py namespaces; echo "rc=$?"` prints `mount namespaces listed by the kernel and read from their own root: <N> besides this one` and rc 0.
         - Any other answer (rc 1 with `REFUSED:`, for example a kernel without the list) means G5 cannot prove its scope on this node. **Stop ④7 for this path; that is an allowed result, not a failure** (PM decision 2026-12-12). Report the output. The user decides what follows, for example rebooting the node, checking that the path has no mount left, and then deleting it.
       - **If `$W/d4/g3/table/` already exists** (a resumed ④7): go on at 4 with the table and the hash the user approved. With no approval recorded, stop and report.
       - **When `check` refuses copies it did not record** (for example a service restarted and made new ones):
         - **Before any `NEXT` line of 4 has been run:** make a new table into a new directory (`table-2/`, …) and show it to the user as in 3. On approval, record its hash in `approved-2.sha256`, and from then on use `table-2/table.json` with that hash, the pair together, in every `check` and in 5. The old pair is no longer used.
         - **After any `NEXT` line of 4 has been run:** a new table cannot be made, because `table` refuses a tree that is partly gone. Stop. Report the last `check` output: what is still mounted and attached, and the copies it refused. Wait for the user's decision.
     - **2. The table:** `mkdir -p $W/d4/g3`, then `… issue124_g3_mounts.py table 16 $W/d4/g3/table > $W/d4/g3/table.txt; echo "rc=$?"`, and read `table.txt` whole.
       - The tool makes `table/` and each `check-<NN>/` itself, and refuses one that exists.
       - It writes `table.json` and prints one line per device: device, MAJ:MIN, AUTOCLEAR, backing file (with `device ino`), target, peer group, and the upper and lower mount IDs with their parents.
       - Its last line is `table.json sha256 <hash>`.
       - It refuses unless all of these hold:
         - **The self-bind:** exactly one mount at the path, a bind of its parent's own filesystem onto the same place.
         - **Each device:**
           - exactly one upper and one lower mount, with the same target and one peer group;
           - ext4, mounted whole (root `/`);
           - nothing mounted under them.
         - **Nothing else at or under the path.**
         - **Backing:**
           - each device is in the loop list, and its backing is exactly one regular file `<path>/<id>/{control,native}.ext4`, matched by device and inode;
           - no two candidate files are the same file (a hard link);
           - **every loop device attached to any regular file of the tree** is a table device, mounted or not (#130 review r2). The tool reads every file in the path's own filesystem by device and inode. Files hidden under a mount are seen once that mount is gone, at a later `check`.
         - **Nothing of the tree outside the path** in this namespace. A bind of the tree or a subdirectory elsewhere would still show the files `rm` removes. Other views of the same filesystem whose root lies outside the tree are fine.
         - **Propagation, as the kernel does it** ([sharedsubtree](https://docs.kernel.org/filesystems/sharedsubtree.html), `fs/pnode.c`; #130 review r2):
           - An umount of a mount whose parent is in peer group N reaches every mount that receives from N, in any namespace: N's peers, its slaves, and on through a slave's own peer group.
           - In each of those, it takes the mount at the same place, **whatever its device**.
           - For every table row, each mount at such a place must be a copy of the row (same MAJ:MIN and root). Anything else there refuses, because the umount would take it too.
           - A receiving mount of another filesystem refuses as undecidable.
         - **In another mount namespace,** a mount of the tree only where an umount of a table row reaches it, for example a systemd service's private namespace. The host's umounts then take it along.
           - A copy whose parent receives nothing refuses, whatever its own `master:` tag. It would outlive the host's mounts, hold the files, and keep an AUTOCLEAR device attached.
           - **Every such copy is part of the table** (#130 review r3): namespace, mount ID, parent, target, device, root and tags. The approved hash covers it.
         - **The namespaces come from the kernel's list** (#130 review r5, r6):
           - The tool walks the kernel's list of mount namespaces both ways from its own (`NS_MNT_GET_NEXT` / `NS_MNT_GET_PREV`), not the processes. A namespace that only a thread or an open descriptor keeps alive is in that list.
           - Each listed namespace is read through the descriptor the list gave, so the namespace listed is the one read.
           - A kernel that cannot give the list refuses. So does a namespace that a thread (`/proc/*/task/*/ns/mnt`) or an open descriptor (`/proc/*/fd/*`) refers to but the list lacks.
           - **The list must be able to be whole.** Linux v6.13 silently leaves out the namespaces the caller lacks `CAP_SYS_ADMIN` over, and still ends the list normally. So the tool refuses unless it runs in the initial user and PID namespaces (the host, not a container), with `CAP_SYS_ADMIN` effective, and, under SELinux enforcing, as `unconfined_t`.
           - **Security modules** (#130 review r7): the active ones are read from `/sys/kernel/security/lsm`. The tool refuses if that list cannot be read or is empty, or if a module that may refuse a capability is active (anything outside `capability`, `lockdown`, `yama`, `landlock`, `integrity`, `ima`, `evm`, `ipe` and `selinux`; `bpf` and `apparmor` included).
           - With `selinux` in that list, `/sys/fs/selinux/enforce` must read `0` (permissive) or `1` (enforcing, then only as `unconfined_t`). Anything else, a missing or empty file included, refuses. SELinux counts as off only when the list lacks it.
           - A namespace that an nsfs bind mount holds (fstype `nsfs`, root `mnt:[N]`), in this namespace or a listed one, must be listed too.
           - These checks apply to `namespaces`, `table` and `check` alike.
         - **Each namespace is read from its own root** (#130 review r3, r4):
           - `/proc/<pid>/mountinfo` shows only what that process's root reaches. A process chrooted to a mount's root shows one row at `/`, which looks whole. So the tool never uses another process's view.
           - For each other namespace, a forked child of the tool enters it with `setns(CLONE_NEWNS)`. That sets the child's root to the namespace's root. The child then reads its own mountinfo and exits; nothing else changes.
           - A namespace that cannot be entered or read, or whose view is not whole (one row without a visible parent, at `/`), refuses: its propagation cannot be decided.
           - This namespace's own view must be whole too.
           - **Everything is read twice:** this namespace, the loop list, and every other namespace. The two reads must be identical; a change in between refuses, and `check` is simply run again.
         - **Exactly 16 devices**, G3's count.
       - **A refusal stops ④7 for this path.** That includes a tree with no mount left at all. Report it; deleting it then needs a new user decision.
     - **3. User confirmation, right before 4 (G5):**
       - Show the user the printed table, including the copies in other namespaces and its last line, the sha256.
       - G5 approved "delete after the fix is merged", but this table's shape differs from what G3 approved. Go on only on the user's answer to this table.
       - Record the hash the user approved, taken from the tool's output and never typed: `awk 'END {print $3}' $W/d4/g3/table.txt > $W/d4/g3/approved.sha256`. It must equal the first field of `sha256sum $W/d4/g3/table/table.json` and the value the user saw.
     - **4. One step at a time.** Before every step:
       - run `H=$(cat $W/d4/g3/approved.sha256)`, then `… issue124_g3_mounts.py check $W/d4/g3/table/table.json "$H" $W/d4/g3/check-<NN> > $W/d4/g3/check-<NN>.txt` with `NN` = 01, 02, …;
       - the tool refuses a table whose sha256 is not `H`.
       - It compares the live state with the table:
         - every mount at or under the path is a table row with the same fields;
         - a lower mount is gone only after its upper;
         - the self-bind is gone only after every upper;
         - a table device is attached, with the same fields, while any of its mounts is there;
         - the loop, outside-the-path, propagation and other-namespace rules of 2, for the rows still present. So the umount a `NEXT` line names reaches only copies of its row, and a copy in another namespace that no present row's umount reaches refuses.
         - **The copies:** a copy the table did not record, or one whose fields changed, refuses. A recorded copy that is gone is fine, since the host's umounts take copies along.
       - It prints each device's state, then a `STEP:` line that says what comes next (for the record), and last one line to act on. Act only on that last line, then check again:
         - **`NEXT: <command>`:** everything after `NEXT: ` is one shell command. Run exactly it, and nothing else. In order:
           1. `umount -- <target>`: the upper mounts, deepest first.
           2. `umount -- <path>`: the self-bind, once no upper is left. A lower mount cannot be named while the bind covers it, so the bind goes before the lowers. This is not the order "upper, lower, bind" the issue first suggested.
           3. `umount -- <target>`: the lower mounts, now reachable.
           4. `losetup -d <device>`: an AUTOCLEAR 0 device, once all its mounts are gone. This is G3's rule; production has no AUTOCLEAR 0 device.
         - **`WAIT: <device> …`:** all its mounts are gone but it is still attached (AUTOCLEAR 1). Run nothing; check again after 5 s. If it says the same 3 times in a row for the same device, stop and report: something else holds it.
         - **`DONE: …`:** nothing of the tree is mounted anywhere, and no table device is attached.
       - **The kernel decides one thing here.** Umount propagation may take a lower mount away together with its upper (the two are peers). Then `check` shows it gone, and no lower step follows. If not, the lowers are unmounted after the bind. Both are allowed; any other change stops.
       - At most 16 × 2 + 1 umounts, plus the waits. More `NEXT` lines than that stop.
     - **5. Remove**, after the consumer check has passed once more:
       - one command, so nothing runs in between: the final `check` and its rc, its last line starting with `DONE: `, `realpath -e` equal to the literal path, then `rm -rf --one-file-system -- /var/lib/anxious-lookout/user-runners`.
       - For example (NN the next number): `P=/var/lib/anxious-lookout/user-runners; H=$(cat $W/d4/g3/approved.sha256); python3 -I -B backend/ops/issue124_g3_mounts.py check $W/d4/g3/table/table.json "$H" $W/d4/g3/check-NN > $W/d4/g3/check-NN.txt && tail -n 1 $W/d4/g3/check-NN.txt | grep -q '^DONE: ' && [ "$(realpath -e -- "$P")" = "$P" ] && rm -rf --one-file-system -- "$P"; echo "rc=$?"`
       - The backing files lie inside the path and go with it.
     - **Production only:**
       - the real propagation;
       - what an umount takes with it;
       - the AUTOCLEAR release;
       - the timing of those;
       - which other mount namespaces exist on the node;
       - whether the kernel's propagation matches the rule in 2. The tool's rule follows the kernel documentation and `fs/pnode.c`, and is tested with fixtures only;
       - the scope checks on the node: the initial namespaces' fixed inode numbers (`user:[4026531837]`, `pid:[4026531836]`), `CapEff`, the active security modules (a node whose list names `bpf`, as many RHEL-family kernels do, stops here), the SELinux state, and the SELinux domain of the shell the tool runs from. Any mismatch refuses at step 1.
       - the kernel's namespace list (`NS_MNT_GET_NEXT` / `NS_MNT_GET_PREV`) as root: whether the production kernel offers it, and that its end is `ENOENT`. Any other answer refuses, so G5 then stops at step 1.
       - entering each namespace with `setns` as root. The unit tests run that path only where it is refused (no `CAP_SYS_ADMIN`); the views themselves come from fixtures.
       - The unit tests feed the tool production's shape, both propagation outcomes, aliases and copies in another namespace; they do not mount anything.
     - Nothing is copied (D6). Any step that fails or reads differently stops. Report what is still mounted or attached; do not adapt the step on the node.
8. Chatbot keys left in ConfigMap `hosting-config` (names from ⓪): remove the keys. The api no longer reads them; the values are recorded in `$W/live`.
9. ✗ A storage driver installed for the runner (OpenEBS LVM: namespace `openebs`, its StorageClasses and CRDs), **only if**, read again after items 3–4:
   - no PVC or PV anywhere uses that driver or its StorageClasses;
   - no backing volume of it (LVMVolume) remains;
   - **no snapshot of it remains:**
     - no VolumeSnapshot in any namespace whose class or content uses this driver;
     - no VolumeSnapshotContent with this driver, whatever its deletionPolicy (a `Retain` content outlives its PVC and VolumeSnapshot);
     - no LVMSnapshot;
     - on the node, no LV left in the OpenEBS volume groups, snapshot LVs (with an origin) included;
   - each of these lookups succeeds. A missing CRD counts as none only when ⓪3 also found it missing.
   - The gate packet shows ⓪3's snapshot objects and LVs with this item. Any of them still present now stops ④9.
   - If a protected object still uses it, the driver stays. That is reported, not a failure. The gate packet shows the driver item with the ⓪ consumer list. A consumer that appears later stops this item.

**Recovery copies stay through ④.** No step up to here deletes the ③ pair (the full DB dump, the image archive, the candidate DB `restore_124_<run-id>`, the candidate PVC), its `$W` files, or a failed-state pair from "Incident after 0012". They end only in ⑤.

## ⑤ End of the recovery window: delete #124's recovery copies (PM decision D7, 2026-12-11)

The ③ pair holds pre-0012 data, including the removed chatbot and runner tables. Nothing of it is kept after the window (D1, D6).

**The window ends when all of these hold, in this order:**
1. 0012, R and ④ have finished in production.
2. The site checks have passed.
3. The user has recorded "운영 복구 기간 종료" (production recovery window closed) in #124.

Closing #124 is not the end: the PR merge closes it before production runs.

**Approval:** ⑤ is not covered by the GATE approval. It needs its own user approval, given when the window is recorded as closed, for the list below.

**Not after a switch.** If "Incident after 0012" switched the site to the ③ pair, that pair is the live data (POSTS.md "Isolated restore before cutover"), and ⑤ does not run. What to delete then (the pre-switch DB and PVC, the failed-state pair) is a new user decision.

Even without a recorded switch, these must hold right before ⑤ starts, or nothing in ⑤ runs:
- the api Deployment's volumes do not name the candidate PVC;
- **the api's effective database is the main one:**
  - in the serving api Pod, run `python -B -c 'from sqlalchemy.engine import make_url; from app.settings import secret; d = make_url(secret("DATABASE_URL")).database; print("main:", d == "hosting", "candidate:", d == "restore_124_<run-id>")'`;
  - it must print `main: True candidate: False`. Only these booleans are printed, never the URL or credentials;
- no Pod mounts the candidate PVC, **other than the recorded candidate Pod** (same name and UID as ③5), which ⑤1 removes first;
- no connection to the candidate database, read twice 30 s apart.

**Delete these, ✗, without copying, in this order.** Each is checked again right before its deletion against the identity ③5 recorded; any difference or failed read stops that item:
1. **The candidate Pod** `issue124-images-candidate`, if it still exists: same name and UID. Delete it with `preconditions.uid`, and wait until it is gone.
2. **The candidate database** `restore_124_<run-id>` in `postgres-0`:
   - the same name and OID in `pg_database`, and no connection to it (`pg_stat_activity`);
   - then `DROP DATABASE restore_124_<run-id>`. The main `hosting` database is never named here.
3. **The candidate PVC** `m2-hosting/hosting-post-images-restore-<run-id>`:
   - check the same UID and `Bound` to the recorded PV;
   - **right before the delete, no mount is left:**
     - no Pod in any namespace names it;
     - for a CSI volume, no VolumeAttachment for its PV;
   - delete it with `preconditions.uid` (`$K delete --raw … -f -`, the body on stdin).
   - Then its PV, if it stays (`Retain`): `Released` with the recorded claim UID, the same PV UID, deleted with `preconditions.uid`.
   - **Then its backing:**
     - a local-path directory is removed with ④4's identity checks;
     - for a CSI volume, the driver removes the backing. The method is shown in the ⑤ approval. If it is not clear, stop and report.
   - `hosting-post-images` and its PV are never candidates. The name, the UIDs and the claim UID must all differ from theirs.
4. **The ③ files under `$W/backup`** (`db.dump` with its checksum file, `images.tar`, `inventory.json`, row digests and keys, manifests):
   - `sha256sum -c` against the recorded `SHA256SUMS` first;
   - then remove them;
   - the same for each recorded copy, and for a failed-state pair `$W_F`, if one was made;
   - the same for an earlier run's failed ③ files, if "Restart after a failed ③" recorded them: `sha256sum -c` against `$W/carried/failed-<earlier run-id>.SHA256SUMS`, then remove exactly those files.
   - A file that is not in `SHA256SUMS` is reported, not removed.

**Never in ⑤:**
- the main `m2-hosting` database and its PVC;
- `hosting-post-images` and its PV;
- the scheduled backups that existed before #124. They follow their own retention (`infra/hosting/README.md`), which ⑤ does not change.

## Files

- `infra/hosting/render-api-env.sh` (deployment and ConfigMap dumps, both required) → `backend/ops/api_env_patch.py` (`render`, `restore`, `verify`, `verify-pod`). Standard library only; reads saved dumps; no cluster access.
- `infra/hosting/render-issue124-pod.sh` (`live` / `candidate` operator Pods) and `backend/ops/issue124_candidate.py`:
  - `check`: the candidate;
  - `verify-live`: the 0012 verify Pod;
  - `routes`: removed routes, controls and listeners, in any API Pod;
  - `manifest` and `rowdiff`: standard library only.
- #128:
  - `backend/ops/issue124_selinux.py` (`level`): L's level from the node's context read. Standard library only.
  - `render-issue124-pod.sh live` takes `SELINUX_LEVEL`, and `api_env_patch.py verify-pod` takes `--selinux-level`; `candidate` takes none.
  - `backend/ops/issue124_finalize_ns.py NAMESPACE UID`: G2's finalize tool, from b326d38's `issue61/w1c-finalize-ns.py`, with the name and UID as arguments. Standard library only; run as root on the node.
- #130:
  - `issue124_finalize_ns.py` prints a refused call's HTTP status and Status reason, and retries a 409 `Conflict` from the start (rc 4 if every call conflicts).
  - `backend/ops/issue124_g3_mounts.py` (`table`, `check`): ④7's G5 table from mountinfo, and the next single step. It changes nothing. Standard library only; run as root on the node.
- `infra/hosting/issue124-table-hashes.sql` (per-table digests), `issue124-row-keys.sql` (per-row key and digest) and `issue124-removal-plan.sql` (what 0012 removes, with classified dependencies). All are read only.
- Existing: `render-image-patch.sh`, `render-migration.sh` (`REVISION=0012_remove_chatbot`), `db-backup.sh`, `ops.post_image_inventory`, `app.restore_research`.
