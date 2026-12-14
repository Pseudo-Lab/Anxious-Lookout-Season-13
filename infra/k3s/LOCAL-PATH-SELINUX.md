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
- Work files go in `W=/root/issue134/<run-id>`. Run ids are `r` + `YYYYMMDDhhmm`. Before B: `umask 077 && mkdir -p -- "$W/b" "$W/c" "$W/r" "$W/e" "$W/f"; echo "rc=$?"` (#134 review r5). Every step below writes into these, or into a new directory it makes inside one of them.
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

## C. The fix (production change, approved; into `$W/c/<n>/`)

**Why a gate.** A provisioner that starts (it reads the template only then, see 5) queues every PV again and runs the delete helper for each `Released` `Delete` local-path PV (sig-storage-lib-external-provisioner). With the fix, such a helper now succeeds. So right before the fix goes live (3) and right before the restart (5), `$T gate` must show that **no delete is pending except the PVs approved for this run**: in E, only E1's `probe-a` PV; when C runs alone, none. It refuses on:
- a local-path `Delete` PV that is not `Bound` to a claim that the PVC list read with it shows as live and bound to it, with the same UID, namespace and name. So `Released`, `Failed`, `Available` and being-deleted PVs refuse, and so do PV and PVC lists read moments apart that disagree;
- a PVC being deleted on a local-path PV;
- a delete helper Pod for a PV that is not approved.

Approvals are given as `<PV name>=<PV UID>`. The same name with another UID is not approved.

A refusal stops C. Such a PV is reported to the user, who decides about it before C runs again.

**Attempts.** Each pass through 1–5 is attempt `n` (1, 2, …) in its own new directory: `n=<n>; A=$W/c/$n; mkdir -p -- "$W/c" && mkdir -m 0700 -- "$A"`. `mkdir` fails on a directory that exists, so no attempt reads or applies a file of an earlier one; `patch` also refuses to overwrite a file (rc 2) (#134 review r4).

**If C does not finish.** Once 2 has run, a stop anywhere in C is followed by the rollback below, which ends in the plain state from any state C can leave (including a `.skip` file with a plain ConfigMap). In E, "After C, any failure" says the same with its diagnostics.

1. **Fresh read and patch file.** `$K -n kube-system get configmap local-path-config -o json > $A/cm-before.json`, then `$T patch $A/cm-before.json $A/patch.json`.
   - `PATCH WRITTEN`, rc 0: go on with 2–5.
   - `ALREADY FIXED`, rc 0: do 2 (the `.skip` file must exist even then, or the next k3s start undoes the fix), skip 3, and do 4 and 5.
2. **Keep k3s from rewriting it.** `M=/var/lib/rancher/k3s/server/manifests; test -f $M/local-storage.yaml && touch $M/local-storage.yaml.skip && test -f $M/local-storage.yaml.skip && ! test -L $M/local-storage.yaml.skip; echo "rc=$?"`, then `ls -l $M > $A/manifests.txt`.
   - k3s checks only that `local-storage.yaml.skip` exists next to the manifest; its content does not matter. So that is what is checked.
   - See D for what this changes.
3. **Gate, then the patch, one chained command.** `<approved PVs>` is `<probe-a PV>=<its UID>` from E1's `pv.json` in E, and nothing otherwise:

   ```sh
   $K get pv -o json > $A/pvs-3.json && $K get pvc -A -o json > $A/pvcs-3.json \
     && $K get pods -A -o json > $A/pods-3.json \
     && $T gate $A/pvs-3.json $A/pvcs-3.json $A/pods-3.json <approved PVs> > $A/gate-3.txt \
     && $K -n kube-system patch configmap local-path-config --type=json --patch-file=$A/patch.json; echo "rc=$?"
   ```

   - The patch first tests the ConfigMap's UID, its `resourceVersion` and its whole `data` as read in 1. Any change since 1 (a script, `config.json`, the template, anything) makes the API server refuse it.
   - On a refusal of the patch, start again at 1 as attempt `n+1`, at most 3 attempts; never patch by hand. A gate refusal, or a third patch refusal, stops C: then the rollback.
4. **Check.** `$K -n kube-system get configmap local-path-config -o json > $A/cm-after.json`, then `$T verify $A/cm-after.json` must print `FIXED:` with rc 0.
5. **Gate again, then load it now.** The provisioner as k3s ships it (v0.0.37, no `CONFIG_MOUNT_PATH`) reads `helperPod.yaml` from the API when it starts and never again (#134 review r5). So the fix is live only in a provisioner Pod started after 3, and this step must show one:

   ```sh
   $K get pv -o json > $A/pvs-5.json && $K get pvc -A -o json > $A/pvcs-5.json \
     && $K get pods -A -o json > $A/pods-5.json \
     && $T gate $A/pvs-5.json $A/pvcs-5.json $A/pods-5.json <approved PVs> > $A/gate-5.txt \
     && $K -n kube-system get configmap local-path-config -o json > $A/cm-5a.json \
     && $K -n kube-system get pods -l app=local-path-provisioner -o json > $A/prov-5a.json \
     && $K -n kube-system rollout restart deployment/local-path-provisioner; echo "restart rc=$?"
   $K -n kube-system rollout status deployment/local-path-provisioner --timeout=180s; echo "status rc=$?"
   ```

   - **Then the proof,** `k=1`, `2`, …: `$K -n kube-system get pods -l app=local-path-provisioner -o json > $A/prov-5b-$k.json && $K -n kube-system get configmap local-path-config -o json > $A/cm-5b-$k.json && $T fresh fixed $A/cm-5a.json $A/prov-5a.json $A/prov-5b-$k.json $A/cm-5b-$k.json; echo "rc=$?"`. It must print `FRESH:`. It refuses unless:
     - both ConfigMap reads are fixed and unchanged;
     - there is exactly one provisioner Pod;
     - that Pod is Running and Ready, and is not one listed before the restart.
   - **If it refuses,** read again 30 s later, up to 5 times. Each refusal is recorded with the restart and status rc.
   - **No `FRESH:` after the fifth,** or a failure before the restart: C is not finished, so the rollback follows (in E, "After C, any failure").
   - The restart pauses provisioning for a few seconds.
   - **Why the gate before it.** Any provisioner start after 3 loads the fix: this restart, or one for another reason (eviction, a node reboot). The gate of 3 covers the time until 5.

**Rollback** (same approval as C, into `$W/r/<n>/`). **It always goes through to 5** (#134 review r4, PM 12-13). It ends in the plain state from every state C can leave: the fix live, the patch refused with the `.skip` file made, or C never past 2.
- **A gate here records; it does not stop.** The rollback only takes the level out again. The plain template can delete no more than the fixed one, so going on is never worse than stopping with the fix live.
- **A refusal is reported with its output.** The PVs it names are the ones a helper could have deleted while the fix was live.
- **The approvals stay as in C:** in E, `<PV-a>=<UID-a> <PV-b>=<UID-b>`, whichever probe PVs exist on a fresh `get pv`; none when C ran alone. With them, the gate output tells the probes apart from anything else.

1. **Attempt `n`** (1, 2, 3): `n=<n>; R=$W/r/$n; mkdir -p -- "$W/r" && mkdir -m 0700 -- "$R"`. The first `mkdir` makes the parent if the rollback is the first step run in this `$W`. Then `$K -n kube-system get configmap local-path-config -o json > $R/cm.json` and `$T rollback $R/cm.json $R/patch.json`.
   - **`PATCH WRITTEN`, rc 0:** go on with 2.
   - **`ALREADY PLAIN`, rc 0, no patch file:** the ConfigMap is plain. C3 was refused or never ran, or an earlier attempt landed. Skip 2 and go on with 3.
   - **Any other result** (a failed read, rc 1, rc 2): attempt `n+1`.
   - **After the third attempt, stop and report.** This is the only stop in the rollback. The ConfigMap is then neither the k3s default nor the fix as this tool writes it, so someone else changed it, and only the user can decide what to restore.
2. **The patch,** after a recorded gate:

   ```sh
   $K get pv -o json > $R/pvs-2.json; $K get pvc -A -o json > $R/pvcs-2.json; $K get pods -A -o json > $R/pods-2.json
   $T gate $R/pvs-2.json $R/pvcs-2.json $R/pods-2.json <approved PVs> > $R/gate-2.txt; echo "gate rc=$?"
   $K -n kube-system patch configmap local-path-config --type=json --patch-file=$R/patch.json; echo "rc=$?"
   ```

   - The patch tests UID, `resourceVersion` and `data` as read in 1. A refusal (rc ≠ 0) goes back to 1 as attempt `n+1`.
3. **Load it now, in a new provisioner instance** (#134 review r5). A running provisioner never rereads the template, so the plain ConfigMap alone does not end the fix. Restart attempt `j` (1, 2, 3) in `$R/3-$j/` (`mkdir -m 0700`):

   ```sh
   $K get pv -o json > $R/3-$j/pvs.json; $K get pvc -A -o json > $R/3-$j/pvcs.json; $K get pods -A -o json > $R/3-$j/pods.json
   $T gate $R/3-$j/pvs.json $R/3-$j/pvcs.json $R/3-$j/pods.json <approved PVs> > $R/3-$j/gate.txt; echo "gate rc=$?"
   $K -n kube-system get configmap local-path-config -o json > $R/3-$j/cm-a.json; echo "cm rc=$?"
   $K -n kube-system get pods -l app=local-path-provisioner -o json > $R/3-$j/prov-a.json; echo "pods rc=$?"
   $K -n kube-system rollout restart deployment/local-path-provisioner; echo "restart rc=$?"
   $K -n kube-system rollout status deployment/local-path-provisioner --timeout=180s; echo "status rc=$?"
   ```

   - **Then the proof,** `k=1`, `2`, …: `$K -n kube-system get pods -l app=local-path-provisioner -o json > $R/3-$j/prov-b-$k.json && $K -n kube-system get configmap local-path-config -o json > $R/3-$j/cm-b-$k.json && $T fresh plain $R/3-$j/cm-a.json $R/3-$j/prov-a.json $R/3-$j/prov-b-$k.json $R/3-$j/cm-b-$k.json; echo "rc=$?"`.
     - It must print `FRESH:`: a provisioner Pod started after the plain ConfigMap was read, and that ConfigMap unchanged since.
     - It is read again 30 s later, up to 5 times.
   - **No `FRESH:`:** the next restart attempt `j+1`.
   - **A ConfigMap that is no longer plain** (someone changed it): back to 1 as the next attempt `n`.
   - **After the third restart attempt without `FRESH:`,** 4 and 5 are still done, and the rollback ends `ROLLBACK INCOMPLETE` (see "The result" below).

4. **Hand the add-on back to k3s.** `M=/var/lib/rancher/k3s/server/manifests; rm -f -- $M/local-storage.yaml.skip; ! test -e $M/local-storage.yaml.skip; echo "rc=$?"`. A non-zero rc is recorded and 5 is still run.
   - B2 found no `.skip` file before C, so any that exists now is this run's.
   - From the next k3s start, k3s manages the add-on again.
5. **Check that it is plain.** All of these are run and reported, each with its own rc:
   - `$T plain` on a fresh ConfigMap read must print `PLAIN:` with rc 0;
   - `test -e /var/lib/rancher/k3s/server/manifests/local-storage.yaml.skip` must fail;
   - `FRESH:` from 3.

   - **A fresh read that is not plain** means someone changed the ConfigMap after 3. Go back to 1 as the next attempt `n` while attempts remain; that attempt needs its own `FRESH:` again.
   - Nothing else is retried by changing anything.

**The result** (#134 review r6). The rollback ends with one of two lines, and the report carries every rc above:
- **`ROLLBACK COMPLETE`** only when, in the last attempt, all of these hold:
  - 3 gave `FRESH:`;
  - 4 gave rc 0;
  - all three checks of 5 passed.
- **`ROLLBACK INCOMPLETE: <step> rc=<rc>`** in every other case. It names each step that did not pass, for example `3 no FRESH`, `4 rc=1`, `5 plain rc=1`, or `1 three attempts`.

  Nothing goes on after it. In E that means no probe deletes and no F. The user decides.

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
   - **The volume's identity, for `cause`,** before anything can remove it. This is the filesystem name the audit log uses, and the inode of the directory and of every entry under it:

     ```sh
     MM=$(findmnt -n -o MAJ:MIN --target "$DIR" | tr -d ' ') && D=$(readlink -e "/sys/dev/block/$MM") \
       && { printf 'dev %s\n' "${D##*/}"; find "$DIR" -xdev -printf 'ino %i\n'; } > volid.txt; echo "rc=$?"
     ```

     The node's `findmnt` (util-linux 2.37.4) pads the column (`252:0␠␠`), and an unpadded `readlink -e` then fails. `tr -d ' '` removes the padding (#134 issuecomment-7672488902).
4. Delete `writer-a`. Then delete `probe-a` with its UID as precondition: `$K delete --raw /api/v1/namespaces/<ns>/persistentvolumeclaims/probe-a -f -` with `{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"<uid>"}}` on stdin.
5. Within 100 s, while the helper Pod exists:
   - repeat `$K -n kube-system get pod helper-pod-delete-$PV -o json > helper.json` until `.status.phase` is `Failed` or `Succeeded`;
   - then `$K -n kube-system logs helper-pod-delete-$PV > helper.log`;
   - `$K -n kube-system get events --field-selector involvedObject.name=helper-pod-delete-$PV -o json > events.json` and `$K -n kube-system logs deployment/local-path-provisioner --since=15m > provisioner.log`. These are kept as the record; the classifier does not read them;
   - `ausearch -m AVC -ts today --input-logs > avc.txt 2> avc.err </dev/null` (rc 0, or rc 1 with `<no matches>`);
   - `stat -c %C "$DIR" > dirctx.txt` again;
   - **the helper container's own label**, while the Pod still exists: `CID=` the `.status.containerStatuses[0].containerID` of `helper.json` without `containerd://`, then `/usr/local/bin/k3s crictl inspect "$CID" > inspect.json; echo "rc=$?"`.
6. `$T cause helper.json helper.log avc.txt dirctx.txt volid.txt inspect.json`. It ties the denials to this helper container and this volume; denials of other processes, files, times or filesystems do not count.
   - It first checks that `inspect.json` is that Pod's one container: the same container ID and the same Pod UID. The SELinux label containerd gave the container is in `info.runtimeSpec.process.selinuxLabel`.
   - It prints `CAUSE` only when all of these hold:
     - the helper failed, with known start and finish times;
     - its log has `rm: … Permission denied` on the volume;
     - the audit log has denials of `rm` that say `permissive=0` (a record without that field is not counted):
       - whose source context is exactly the helper container's label, a `container_t` level other than the volume's;
       - on the volume's level;
       - within the helper container's run (±2 s);
       - on the volume's filesystem (`dev`), on an inode of the volume or below it.

   Its answers:
   - **`CAUSE: SELinux MCS …`, rc 0:** report the two levels and the count, and go on with C, with `probe-a`'s PV as the one approved PV of its gate. Then E2.
   - **`NOT SHOWN: …`, rc 1:** **stop and report to PM; the cause is not shown to be SELinux.** Do not run C. `probe-a`'s PV is left `Released`. After the provisioner gives up (no `helper-pod-delete-$PV` for 5 minutes), remove it with F, as approved for this check.
     - **"Gives up" is not proved by 5 quiet minutes** (#134 issuecomment-7683257166). The provisioner backs off between attempts: production showed `failures=6 threshold=15` after 24 minutes. A later attempt can still come.
       - Without C, such a helper fails again, and `manual` refuses while one exists. So F is still safe after 5 quiet minutes.
       - Report the last `failures=` count from the provisioner log with F.
     - **When the helper's log is empty and no denial was recorded**, as in production, dontaudit rules can hide the denial. The diagnosis in `infra/hosting/issue134/README.md` (D) repeats E1 in a window without dontaudit rules (#134 H1).

**E2. After C:**
- **`probe-a`'s PV.** The provisioner retries it with the new template. `$K wait --for=delete pv/$PV --timeout=900s`, then on the node `stat "$DIR"` must fail with "No such file".
  - If the PV is still there after 900 s, that is not yet a failure: the provisioner backs off. Report it, go on to E3, and remove it with F at the end.
- **E3, a new volume end to end** (into `$W/e/b/`):
  1. **The namespace from E1 is reused; it is not created again.** `$T probe <run-id> b $W/e/b`, then `$K create -f` only `$W/e/b/pvc.json` and `$W/e/b/pod.json`. Then E1 2–3 for `writer-b` and `probe-b`.
     - This also shows that the **create** helper works with the new template: the PVC binds and the writer succeeds.
     - A failure here is not E1's "stop": C is live, so it goes to **"After C, any failure"** below.
  2. Delete both as in E1 4.
  3. `$K wait --for=delete pv/<PV-b> --timeout=300s`, then `stat "<DIR-b>"` on the node must fail with "No such file".
  - **Pass:** E3 removed both the PV and the directory.
  - **Any other result:** "After C, any failure" below.

**After C, any failure** (#134 review r3). This covers every failed or unclear step from C3 on:
- E2;
- E3 1–3 (create, writer, deletes, waits);
- **E4** (namespace delete, inventory, `hosting-post-images`, health, web, `verify`; #134 review r6);
- a failing read among them.
- **This path is the exception to the rule that a failed read stops the step:** C is live, so stopping would leave it live.
- **Diagnostics come first, but never block the rollback.**
  - Into `$W/e/fail/` (`mkdir -p -m 0700`), take what is still there, each with its rc recorded:
    - `helper.json`, `helper.log`, `events.json`, `inspect.json`, `avc.txt` as in E1 5, for the probe PV whose delete failed;
    - the probe PVCs, PVs and Pods (`get -o json`).
  - A read that fails or finds nothing, such as `NotFound` because the helper was never made or was already removed at its timeout, is written down as missing and **does not stop this path**.
  - `cause` may be run on whatever is complete. Its answer is reported, and does not change what follows.
- **Then, in this order:**
  1. **Rollback,** through its check 5. Its gates approve the probe PVs that exist now, each `<name>=<UID>` from a fresh `get pv`. A probe PV still `Bound` to its live PVC needs no approval: `gate` accepts it as it is.
     - **Only `ROLLBACK COMPLETE` goes on to 2.** Any `ROLLBACK INCOMPLETE` (rollback 3, 4, 5 or 1) stops here, with the report of the failed steps and their rc; 2–5 do not run. A probe delete could still meet the fixed template or a `.skip` file still in place.
     - The rollback's gates record and do not stop. A refusal naming any other PV is reported with its output: that PV is outside this check.
  2. **Remove the probe objects.**
     - `writer-a`/`writer-b`, if they exist, deleted by name.
     - Each probe PVC that still exists, deleted with its UID as precondition.
     - A PVC without a PV (`Pending`) leaves nothing behind.
  3. **Wait for the provisioner to give up:** no `helper-pod-delete-<probe PV>` for 5 minutes. With the template back to plain, such a helper fails again as before C.
  4. **F for each probe PV still present.**
  5. **Delete the namespace.** A final `gate` with no approvals must pass, and so must `$T plain` on a fresh read.
- **Report:**
  - which step failed;
  - the diagnostics taken and missing;
  - the rollback result;
  - what F removed.
- **E4, the end.**
  - `$K delete namespace issue134-check-<run-id>` (no PVC is left in it). Run it with `--wait=false`.
    - **On the production node it does not end by itself.** The namespace stays `Terminating` with nothing left, because `v1beta1.metrics.k8s.io` is `Available=False (MissingEndpoints)` (metrics-server cannot reach kubelet TCP 10250, #13). Namespace finalization waits on discovery.
    - When `get ns` shows `Terminating` with the condition `NamespaceDeletionDiscoveryFailure` naming only `metrics.k8s.io/v1beta1`, end it with `infra/hosting/issue134/finalize_check_ns.py` (README, N). That tool proves the namespace is empty and pins its UID (#134 H1).
    - Its rc 0 counts as this step passing. Any other rc is reported, and is not part of "After C, any failure": nothing in the namespace can delete.
  - `$T inventory` on a fresh `get pv` must equal B3, except for the probe PVs, which must be gone.
  - `hosting-post-images` is `Bound`, health is 200, web is 200.
  - A fresh `$T verify` gives rc 0.
  - **Any of these failing or unclear** goes to "After C, any failure" above, like E2 and E3.

## F. Manual cleanup of a `Delete` local-path PV (production change, approved per PV)

**Use it** when C cannot be used, when a helper fails again, or for a PV the provisioner has given up on. This is #134's order (#124 ④4/⑤): identity read, again right before `rm`, `rm -rf --one-file-system`, then the PV deleted under a UID precondition. Work in `F=$W/f/<pv>` (mode 0700).

1. **Cluster side, read 1:**
   - `$K get pv <pv> -o json > $F/pv-1.json`;
   - `$K get pv -o json > $F/pvs-1.json`, `$K get pvc -A -o json > $F/pvcs-1.json`, `$K get pods -A -o json > $F/pods-1.json`, each with rc 0;
   - `$K -n kube-system get configmap local-path-config -o json > $F/cm.json`, then `$T root $F/cm.json` with rc 0. It checks the ConfigMap in full and accepts it plain (before C or after a rollback) or fixed, and prints `local-path root: <path> (helperPod.yaml plain|fixed)`. `ROOT=` that path;
   - `$T manual $F/pv-1.json $F/pvs-1.json $F/pvcs-1.json $F/pods-1.json "$ROOT" > $F/manual-1.txt` must print the `PV`, `claim` and `DIR` lines with rc 0; `DIR=` its `DIR` line.

   It refuses unless all of these hold:
   - the PV is a `Released` local-path `Delete` PV of type `local`;
   - its directory is `pvc-<claim UID>_<namespace>_<claim>` directly under the root, and its path resolves to itself on the node;
   - the PV list read with it holds exactly one PV of that name, with the same UID, claim, path, phase and policy. So a single read and a list read moments apart that disagree refuse;
   - no PVC has the claim's UID or is bound to the PV;
   - no other PV's path overlaps the directory, either way, compared as written and as resolved on the node, so a symlink counts;
   - no Pod uses the claim;
   - no Pod's `hostPath` overlaps it, compared the same way. A delete helper mounts the root, so a helper still running refuses: wait until the provisioner stops, then read again.
2. **Node side, read 1:**
   - `[ "$(realpath -e -- "$ROOT")" = "$ROOT" ] && [ "$(realpath -e -- "$DIR")" = "$DIR" ] && stat -c '%d:%i %F' -- "$DIR" > $F/id-1.txt`; `id-1.txt` must say `directory`;
   - `cat /proc/self/mountinfo > $F/mountinfo-1.txt && $T mounts $F/mountinfo-1.txt "$DIR" "$(stat -c %d -- "$DIR")" > $F/mounts-1.txt` must print `MOUNTS: nothing at, under or of <DIR>` with rc 0 (#134 review r3, r4). It passes only when it is clear that `$DIR` is reached by one path alone. It refuses on any of these:
     - a mount at or under `$DIR`;
     - **a hidden or stacked mount** on the way to `$DIR` or on its device: another mount at or above a mount's target that is not one of its parents (mount and parent IDs). Then the mount that really serves `$DIR` is not certain;
     - a mount holding `$DIR` that is not on `$DIR`'s device;
     - **`$DIR` shown at another path.** Any other mount of `$DIR`'s device (same MAJ:MIN) whose filesystem root is at, under or above `$DIR`'s own place in that filesystem. This covers:
       - `$DIR` or a part of it bound elsewhere (kubelet's view of a local volume for a Pod);
       - a directory holding it bound elsewhere, such as `$ROOT` at `/mnt/fixture-view`, where a Pod could use `/mnt/fixture-view/<PV dir>` as hostPath;
       - a second mount of the whole filesystem.

     **It reads the node's own mount namespace,** where kubelet's binds are.

     **F stops when this cannot be shown (PM 12-13).** Some setups that are in fact safe also refuse, such as a directory bound over itself. Then the user decides about the PV.
3. **Right before `rm`, one chained command.**
   - It reads the cluster again and runs `manual` on the fresh lists. Its output must equal read 1's, so a PV, PVC or Pod that started using the path since then stops it.
   - It repeats the node checks, and only then removes:

   ```sh
   $K get pv <pv> -o json > $F/pv-2.json && $K get pv -o json > $F/pvs-2.json \
     && $K get pvc -A -o json > $F/pvcs-2.json && $K get pods -A -o json > $F/pods-2.json \
     && $T manual $F/pv-2.json $F/pvs-2.json $F/pvcs-2.json $F/pods-2.json "$ROOT" > $F/manual-2.txt \
     && cmp -s $F/manual-1.txt $F/manual-2.txt \
     && [ "$(realpath -e -- "$ROOT")" = "$ROOT" ] && [ "$(realpath -e -- "$DIR")" = "$DIR" ] \
     && [ "$(stat -c '%d:%i %F' -- "$DIR")" = "$(cat $F/id-1.txt)" ] \
     && cat /proc/self/mountinfo > $F/mountinfo-2.txt \
     && $T mounts $F/mountinfo-2.txt "$DIR" "$(stat -c %d -- "$DIR")" > $F/mounts-2.txt \
     && rm -rf --one-file-system -- "$DIR"; echo "rc=$?"
   ```

   - Then `stat -- "$DIR"` must fail with "No such file".
   - Any failed check leaves the directory. It is reported, not removed.
4. **The PV, with its UID as precondition.** The UID is the 4th field of `manual-1.txt`'s `PV` line. Send `{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"<that UID>"}}` on stdin to `$K delete --raw /api/v1/persistentvolumes/<pv> -f -`.
   - A conflict or `NotFound` is reported.
   - `NotFound` can be the provisioner having finished the delete itself in between: with C live it may.

**Between the steps.** The PV stays `Released` until 4, so the provisioner may still retry its helper.
- Without C, such a helper fails as before.
- With C, it may remove the directory first. 3 then stops at `realpath -e`, with nothing left to remove.
- A helper running during 3 makes `manual` refuse, because its `hostPath` is the root.

## Files

| File | What it is |
| --- | --- |
| `backend/ops/issue134_localpath.py` | `inventory`, `patch`, `verify`, `plain`, `root`, `fresh`, `rollback`, `gate`, `cause`, `manual`, `mounts`, `probe`. It reads and writes files only; it never accesses the cluster. Standard library, Python 3.9. |
| `backend/config_tests/test_issue134_localpath.py` | Its unit tests: shapes only. |
