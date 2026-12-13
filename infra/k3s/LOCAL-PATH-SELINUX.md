# local-path cleanup on the SELinux-enforcing node (#134)

On the production node, deleting a PVC of a `Delete` local-path PV left the PV `Released` and its directory on disk. This happened twice in #124: the codex-broker volume and ⑤'s candidate volume. Each time the provisioner's delete helper Pod failed 15 times with `create process timeout after 120 seconds`.

This page gives:
- **B:** the read-only check of the cause;
- **C:** the fix and its rollback;
- **D:** how the fix survives k3s restarts and upgrades;
- **E:** the production check;
- **F:** the manual cleanup when the fix cannot be used or fails again.

**What is verified where.** This server and the development Docker have no SELinux. The unit tests (`backend/config_tests/test_issue134_localpath.py`) cover only the tool's inputs and outputs:
- the shapes of the ConfigMap and the patch;
- the cause classifier on recorded text;
- the manual path's reference checks;
- the probe objects.

**Neither the cause nor the effect of the fix has been seen yet.** E is the first run that shows either, and it needs the user's approval.

## A. Why, and what the fix grants

**The cause (assumed until E1 shows it).**
- k3s's `local-path` StorageClass makes `local` PVs (`defaultVolumeType: local`).
- On an enforcing node, the runtime relabels such a volume on every read-write mount, to the mounting Pod's own MCS level (`container_file_t:s0:cX,cY`). This is the same mechanism as #128 (`infra/hosting/REMOVE-CHATBOT.md`, "SELinux").
- The provisioner's helper Pod (local-path-provisioner v0.0.37, as packaged by k3s v1.36.4+k3s1) is another Pod, with another random level. It mounts the local-path root as a `hostPath`, which is never relabelled, and runs `rm -rf "${VOL_DIR}"`.
  - Creating a volume works: it only makes a directory in the root.
  - Removing a used volume does not: MCS denies `container_t:s0:cA,cB` access to `s0:cX,cY`.
- The provisioner waits only for `Succeeded`. A `Failed` helper therefore ends as the 120 s timeout.

**The fix.**
- **What changes.** The helper Pod template (`helperPod.yaml` in ConfigMap `kube-system/local-path-config`) gets a Pod `securityContext.seLinuxOptions.level: "s0:c0.c1023"`, and nothing else.
- **What it grants.**
  - The helper stays `container_t`, so the type rules do not change.
  - Its categories now dominate every `container_file_t:s0:cX,cY`, so its `rm` of a volume directory is allowed.
  - It gets no privileged mode, no capability, no other SELinux type, no other mount, and no other command.
- **Where the wider level reaches.** The helper still mounts only the local-path root, and runs only the packaged `setup` (`mkdir` and `chmod` of the new volume) or `teardown` (`rm -rf` of the one volume). The tool refuses if either script differs from the k3s default.
- **Why that level.** MCS is the only thing that keeps the volume directories apart from a root helper in that root. The level is needed for exactly that, and no smaller level allows removing a volume whose level is unknown in advance.
- **New volumes:** the create helper now makes the directory at `s0:c0.c1023`. The first read-write mount relabels it to that Pod's level, as before. A volume whose first mount is read-only was unreadable before (random level) and stays so.
- **Existing volumes:** they are not touched. A helper runs only when a local-path PV is provisioned or when a `Delete` PV is released.
  - `Retain` PVs never run the delete helper: `hosting-post-images` (patched to Retain, `backend/POSTS.md`) and PostgreSQL (`m2-postgres-retain`).
  - The effect of the fix is that a `Delete` PV whose PVC is deleted now really loses its directory, which is what `Delete` means. B3 lists every local-path PV with its policy, so that list is known before C.

**Rejected:**
- `type: spc_t` or `privileged: true`: much wider than needed.
- `chcon` or relabelling volumes: changes live service volumes, against #128's rule.
- Disabling k3s's `local-storage`: k3s actively uninstalls a disabled add-on, including the StorageClass the service PVCs use.

## Fixed rules

- `K="/usr/local/bin/k3s kubectl"`. The tool is installed with its hash checked, like #124's (`/root/issue134/issue134_localpath.py`, `sha256sum -c` against the hash in the release message), and run as `T="python3 -I -B /root/issue134/issue134_localpath.py"`.
- Work files go in `W=/root/issue134/<run-id>` (`umask 077` first, mode 0700). Run ids are `r` + `YYYYMMDDhhmm`.
- Every command's exit status is recorded apart from what it prints. A failing read stops the step; an empty result from a failed command is never "none".
- Reports carry names, counts, levels, hashes and pass/fail.
- **Approvals:**
  - B is read-only, but it reads the production cluster and audit log, so it runs only after the user approves it.
  - C, E and F change production, and each needs its own approval.

## B. Read-only checks (production, approved; into `$W/b/`)

1. **The node's state.**
   - `getenforce > $W/b/getenforce.txt`. It must say `Enforcing`; anything else stops, because this page is written for that node.
   - `ls -l /var/lib/rancher/k3s/server/manifests/ > $W/b/manifests.txt`. It must list `local-storage.yaml` and no `local-storage.yaml.skip` yet. If the `.skip` file is already there, read D before going on.
2. **The live helper configuration.**
   - `$K -n kube-system get configmap local-path-config -o json > $W/b/cm.json`.
   - `$T verify $W/b/cm.json` (rc and output saved). Before C it prints the `local-path root:` and refuses with `fix is not live`, rc 1.
   - `$T patch $W/b/cm.json $W/b/patch.json` must print `PATCH WRITTEN` with rc 0. This only writes a file, and it shows that the live ConfigMap has exactly the shape C patches.
   - Any other refusal (other scripts, another template, another layout) stops and is reported with the output.
3. **What a delete helper could ever touch.**
   - `$K get pv -o json > $W/b/pvs.json`, then `$T inventory $W/b/pvs.json > $W/b/inventory.txt`.
   - Report the count line and the names of the `Delete` PVs. Any service volume on that list is reported before C, as the one place where the fix matters.
4. **The provisioner.** `$K -n kube-system get deployment local-path-provisioner -o json > $W/b/provisioner.json`. Record the image tag (expected `v0.0.37`) and that it is `1/1` available.
5. **The writer image for E.** `/usr/local/bin/k3s ctr -n k8s.io images ls -q > $W/b/images.txt` with rc 0, then `grep -c 'rancher/mirrored-library-busybox:1.37.0$' $W/b/images.txt`. It must be at least 1, because E's Pods use `imagePullPolicy: Never`.
6. **Earlier denials (supporting only).**
   - Run `ausearch -m AVC -c rm -ts this-month --input-logs > $W/b/avc-past.txt 2> $W/b/avc-past.err </dev/null; echo "rc=$?"`. Accept rc 0, or rc 1 with `<no matches>` in `avc-past.err`.
   - Report `grep -c 'tcontext=[^ ]*:container_file_t:s0:c' $W/b/avc-past.txt`.
   - The two incidents' directories are gone and the audit log may have rotated, so a count of 0 proves nothing. The deciding read is E1.

## C. The fix (production change, approved; into `$W/c/`)

1. **Fresh read and patch file.** `$K -n kube-system get configmap local-path-config -o json > $W/c/cm-before.json`, then `$T patch $W/c/cm-before.json $W/c/patch.json`.
   - If it prints `PATCH WRITTEN` with rc 0: go on.
   - If it prints `ALREADY FIXED`: skip to 4.
2. **Keep k3s from rewriting it.** `test -f /var/lib/rancher/k3s/server/manifests/local-storage.yaml && touch /var/lib/rancher/k3s/server/manifests/local-storage.yaml.skip; echo "rc=$?"`, then `ls -l` that directory into `$W/c/manifests.txt`. See D for what this changes.
3. **The patch.** `$K -n kube-system patch configmap local-path-config --type=json --patch-file=$W/c/patch.json; echo "rc=$?"`.
   - The patch first tests the ConfigMap's UID and the template's current text, so a change since 1 makes it fail.
   - On failure, start again at 1; never patch by hand.
4. **Check.** `$K -n kube-system get configmap local-path-config -o json > $W/c/cm-after.json`, then `$T verify $W/c/cm-after.json` must print `FIXED:` with rc 0.
5. **Load it now.** `$K -n kube-system rollout restart deployment/local-path-provisioner && $K -n kube-system rollout status deployment/local-path-provisioner --timeout=180s; echo "rc=$?"`.
   - Without this, the provisioner rereads the mounted file within about two minutes. The restart makes the moment certain.
   - It pauses provisioning for a few seconds, and touches no volume.

**Rollback** (same approval as C, into `$W/r/`):
1. `$K -n kube-system get configmap local-path-config -o json > $W/r/cm.json`, then `$T rollback $W/r/cm.json $W/r/patch.json`.
2. `$K -n kube-system patch configmap local-path-config --type=json --patch-file=$W/r/patch.json`.
3. The restart of C5.
4. `rm -f /var/lib/rancher/k3s/server/manifests/local-storage.yaml.skip`. From the next k3s start, k3s manages the add-on again.

## D. Persistence across k3s restarts and upgrades

- **Why the `.skip` file.** k3s rewrites and reapplies its packaged manifests, `local-storage.yaml` included, whenever it starts. A patched ConfigMap would go back to the default at the next restart.
- **What it does.** With `local-storage.yaml.skip` in the same directory, k3s ignores that manifest. Per the k3s packaged-components documentation, it does not remove or change the manifest or the resources it created. So the fix stays through restarts.
- **What it costs: a k3s upgrade no longer updates local-path.** The provisioner Deployment, its image, the StorageClass and the ConfigMap stay as they are now, at v0.0.37.
- **On a k3s upgrade,** choose one of:
  - **Keep the pinned add-on.** Nothing to do. After the upgrade, run `$T verify` on a fresh read and check that the `.skip` file is still there.
  - **Take the new packaged version.**
    1. Do the rollback (which removes `.skip`), then the upgrade. k3s then applies its new manifest.
    2. Run B2 again. If the new default still has the shape the tool knows, run C again.
    3. If the tool refuses the new template, stop: back updates the tool for that version.
- **After any k3s restart or upgrade,** a read-only check: `.skip` present, and `$T verify` rc 0.
- **The `.skip` file sits on the node, outside the cluster.** Rebuilding the node, or restoring the k3s data directory from before C, loses it. Then run C again after B2.

## E. Production check (production change, approved; disposable objects only)

**Shape.** Everything lives in a new namespace `issue134-check-<run-id>`, enforced `restricted`:
- PVCs `probe-a` and `probe-b`, class `local-path` (Delete), 1Mi each;
- writer Pods `writer-a` and `writer-b`. Each mounts its PVC read-write as UID 10001, writes one file and exits. The read-write mount relabels the volume to the writer's own level, as a service Pod's mount would.

**Generating the objects.** `$T probe <run-id> a $W/e/a` writes `namespace.json`, `pvc.json` and `pod.json`; the same with `b`.

**Untouched.** No service namespace, PVC or PV is read for writing or changed.

**E1. The cause, before C** (into `$W/e/a/`):
1. Create the namespace, then `probe-a` and `writer-a`, with `$K create -f`.
2. `$K -n <ns> wait --for=jsonpath='{.status.phase}'=Succeeded pod/writer-a --timeout=180s`. Any other result stops and is reported: the create side does not work, which is not this issue.
3. Read the volume:
   - `PV=$($K -n <ns> get pvc probe-a -o jsonpath='{.spec.volumeName}')`;
   - `$K get pv "$PV" -o json > pv.json`;
   - `DIR=` its `.spec.local.path`;
   - `stat -c %C "$DIR" > dirctx.txt` on the node. A `container_file_t` level with two categories is expected (the writer's).
4. Delete `writer-a`. Then delete `probe-a` with its UID as precondition: `$K delete --raw /api/v1/namespaces/<ns>/persistentvolumeclaims/probe-a -f -` with `{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"<uid>"}}` on stdin.
5. Within 100 s, while the helper Pod exists:
   - repeat `$K -n kube-system get pod helper-pod-delete-$PV -o json > helper.json` until `.status.phase` is `Failed` or `Succeeded`;
   - then `$K -n kube-system logs helper-pod-delete-$PV > helper.log`;
   - `$K -n kube-system get events --field-selector involvedObject.name=helper-pod-delete-$PV -o json > events.json` and `$K -n kube-system logs deployment/local-path-provisioner --since=15m > provisioner.log`. These are kept as the record; the classifier does not read them;
   - `ausearch -m AVC -ts today --input-logs > avc.txt 2> avc.err </dev/null` (rc 0, or rc 1 with `<no matches>`);
   - `stat -c %C "$DIR" > dirctx.txt` again.
6. `$T cause helper.json helper.log avc.txt dirctx.txt`:
   - **`CAUSE: SELinux MCS …`, rc 0:** report the two levels and go on with C, then E2.
   - **`NOT SHOWN: …`, rc 1:** **stop and report to PM; the cause is not shown to be SELinux.** Do not run C. `probe-a`'s PV is left `Released`. After the provisioner gives up (no `helper-pod-delete-$PV` for 5 minutes), remove it with F, as approved for this check.

**E2. After C:**
- **`probe-a`'s PV.** The provisioner retries it with the new template. `$K wait --for=delete pv/$PV --timeout=900s`, then on the node `stat "$DIR"` must fail with "No such file".
  - If the PV is still there after 900 s, that is not yet a failure: the provisioner backs off. Report it, go on to E3, and remove it with F at the end.
- **E3, a new volume end to end** (into `$W/e/b/`):
  1. `probe-b` and `writer-b` as in E1 1–3. This also shows that the **create** helper works with the new template: the PVC binds and the writer succeeds.
  2. Delete both as in E1 4.
  3. `$K wait --for=delete pv/<PV-b> --timeout=300s`, then `stat "<DIR-b>"` on the node must fail with "No such file".
  - **Pass:** E3 removed both the PV and the directory.
  - **Fail:** capture the helper as in E1 5–6, run the C rollback, and remove what is left with F.
- **E4, the end.**
  - `$K delete namespace issue134-check-<run-id>` (no PVC is left in it).
  - `$T inventory` on a fresh `get pv` must equal B3, except for the probe PVs, which must be gone.
  - `hosting-post-images` is `Bound`, health is 200, web is 200.
  - A fresh `$T verify` gives rc 0.

## F. Manual cleanup of a `Delete` local-path PV (production change, approved per PV)

**Use it** when C cannot be used, when a helper fails again, or for a PV the provisioner has given up on. This is #124 ④4/⑤'s path, with the checks made by the tool and repeated right before `rm`. Work in `$W/f/<pv>/`.

1. **Cluster side, read now:**
   - `$K get pv <pv> -o json > pv.json`;
   - `$K get pv -o json > pvs.json`, `$K get pvc -A -o json > pvcs.json`, `$K get pods -A -o json > pods.json`, each with rc 0;
   - `ROOT=` the `local-path root:` that `$T verify` prints on a fresh ConfigMap read;
   - `$T manual pv.json pvs.json pvcs.json pods.json "$ROOT"` must print `PV`, `claim` and `DIR` lines with rc 0.

   It refuses unless all of these hold:
   - the PV is a `Released` local-path `Delete` PV of type `local`;
   - its directory is `pvc-<claim UID>_<namespace>_<claim>` directly under the root;
   - no PVC has the claim's UID or is bound to the PV;
   - no other PV's path overlaps the directory, either way;
   - no Pod uses the claim;
   - no Pod's `hostPath` overlaps the directory. A delete helper mounts the root, so a helper still running refuses. Wait until the provisioner stops, then read again.
2. **Node side, read 1**, with `DIR` from 1:
   - `[ "$(realpath -e -- "$ROOT")" = "$ROOT" ] && [ "$(realpath -e -- "$DIR")" = "$DIR" ] && stat -c '%d:%i %F' -- "$DIR" > $W/f/<pv>/id-1.txt`;
   - `findmnt -rn -o TARGET > $W/f/<pv>/mounts-1.txt`, with rc 0. No line may be `$DIR` or start with `$DIR/`;
   - `id-1.txt` must say `directory`.
3. **Delete the PV** with its UID as precondition: `$K delete --raw /api/v1/persistentvolumes/<pv> -f -`, with `{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"<PV uid>"}}` on stdin. A conflict stops.
4. **Right before `rm`, one chained command:**

   ```sh
   [ "$(realpath -e -- "$ROOT")" = "$ROOT" ] && [ "$(realpath -e -- "$DIR")" = "$DIR" ] \
     && [ "$(stat -c '%d:%i %F' -- "$DIR")" = "$(cat $W/f/<pv>/id-1.txt)" ] \
     && findmnt -rn -o TARGET > $W/f/<pv>/mounts-2.txt \
     && ! grep -qxF -- "$DIR" $W/f/<pv>/mounts-2.txt \
     && ! grep -qF -- "$DIR/" $W/f/<pv>/mounts-2.txt \
     && rm -rf --one-file-system -- "$DIR"; echo "rc=$?"
   ```

   - Then `stat -- "$DIR"` must fail with "No such file".
   - Any failed check leaves the directory. It is reported, not removed.

## Files

| File | What it is |
| --- | --- |
| `backend/ops/issue134_localpath.py` | `inventory`, `patch`, `verify`, `rollback`, `cause`, `manual`, `probe`. It reads and writes files only; it never accesses the cluster. Standard library, Python 3.9. |
| `backend/config_tests/test_issue134_localpath.py` | Its unit tests: shapes only. |
