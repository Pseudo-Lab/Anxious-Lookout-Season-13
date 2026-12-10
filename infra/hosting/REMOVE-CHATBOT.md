# #124 Removing the chatbot from a running site

This runbook takes a site running the pre-#124 images to the #124 images and research revision `0012_remove_chatbot`, then removes what the runner left behind. Scope: [#124](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/124) (PM decision on the patch scope and order, 2026-12-10; review conditions on the B4/B5 design, 2026-12-10).

Roles:
- back writes this runbook and, for each run, the exact step sheets;
- review checks each sheet;
- on the development VM, PM runs the checked sheets;
- in production, the user runs them on the node (no remote production access from the agents), after the approvals marked below.

Order (PM): **⓪ live dump → ① Deployment patch → ② image switch → checks → ③ stop writes + paired backup + candidate check → GATE → 0012 → resume → ④ cleanup.** The development VM rehearses the whole order, including both rollback forms (R1, R2), before production starts.

## Fixed rules for every step

- `K="/usr/local/bin/k3s kubectl"`, namespace `m2-hosting`. Work files live in one new private directory per run, `W=/root/issue124/<run-id>` (`umask 077`, mode 0700), never inside the repository. Set `umask 077` in the shell **before** any redirect: `render-api-env.sh` sets its own umask, but the file a redirect creates belongs to the calling shell.
- Every read records its exit status separately from what it counts. A failing lookup stops the step; an empty result from a failed command is never "none found".
- Each step's checks are part of the step. If a check fails or a result is unclear: stop, take no recovery action that is not written here, and report the step, command, exit status and the saved output names.
- Messages and issues get names, counts, hashes and pass/fail only. Env values, Secret contents, dumps, archives and private text stay under `$W`.
- Images are referenced only as `name@sha256:<digest>` after import into the node's containerd (`imagePullPolicy: Never`), as in [RELEASE-ROUNDTRIP.md](RELEASE-ROUNDTRIP.md). The api and web release images come from the approved SHA. Keep the current (pre-#124) api and web images and the runner image until ④ closes the rollback window.

## ⓪ Live dump (read only)

Production: this step needs the user's approval because it reads the live cluster and database, even though it changes nothing. Save every output under `$W/live/`.

0. **Baseline (production):** the runbook is written for the state recorded at the #119 release (2026-11-29 08:11–08:13Z, PM). The look must show all of:
   - main `b326d38` (PR #120) as the api and web `/api/version` / release SHA;
   - research marker `0011_ui_feedback`;
   - the api runtime image `sha256:bc8faf7a851df80ae0629a15068b75032f47e5fac0af229a7c06c552737764a5`, in both the `api` container and the initContainer `runner-pool-input`;
   - the web image `sha256:3e5811856ee6f9c8707f7f058a136046b9db91f01ec62fd7779c961773ffcbba`.
   **Any difference stops the run and is reported:** a different image or marker means a different rollback target and a different 0012 start. The development VM reaches the same start with its baseline step B0 (images built from `b326d38`, then 0011).
1. Objects:
   - `$K -n m2-hosting get deployment api -o json` → `api-before.json`; the same for `web` → `web-before.json`.
   - `get configmap hosting-config -o json` → `hosting-config.json`.
   - `get pvc,pods -o json` → `m2-objects.json`.
   - Secret **metadata only**: `get secret -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,RV:.metadata.resourceVersion`.
   - Current api/web Pod `imageID`s.
2. Patch plan (the removal list comes from this output, not from expectation): `RESEARCH_AGENT_API_ENABLE=<the live literal> bash infra/hosting/render-api-env.sh $W/live/api-before.json [hosting-config.json] > $W/live/api-patch.json 2> $W/live/api-patch-summary.json`.
   - The summary lists the env names, initContainers, volumeMounts and volumes it removes.
   - `REFUSED: …` means the live object has something unreviewed (an unknown initContainer, Secret volume or token volume, a flag that differs, an `envFrom` without its ConfigMap dump). Stop and send the summary to back; the tool's lists change only through review.
   - The flag input must equal the live literal. #124 never turns the PAT API on or off.
3. Runner leftovers, names and counts only:
   - namespaces `codex-runner`, `codex-runner-rehearsal`, `runner-control`, `codex-broker` (`get ns --ignore-not-found`), and per namespace `get all,pvc,secret,configmap,serviceaccount,role,rolebinding,networkpolicy,ciliumnetworkpolicy -o name`;
   - cluster-scoped: `get clusterrole,clusterrolebinding,ciliumclusterwidenetworkpolicy -o name` filtered to runner/broker names;
   - **OpenEBS**:
     - `get pv -o json`, listing each PV's name, `claimRef` namespace/name, storageClass, reclaimPolicy, phase and capacity;
     - `-n openebs get lvmvolumes.local.openebs.io -o json` (names, owner node, size);
     - every Pod in every namespace whose volumes name one of those PVCs.
     A PV whose claim is in a runner namespace, or a Released/Retain PV whose claim was there, is a cleanup candidate. One bound to `m2-hosting` (PostgreSQL data, `hosting-post-images`) never is.
   - systemd: `systemctl list-unit-files 'issue16-*'` and `systemctl list-units --all 'issue16-*'` (supply, controller, observer, restore, storage-root timers/services);
   - node paths, **sizes only** (`du -sx`, never contents): `/etc/anxious-lookout/issue16`, `/var/lib/anxious-lookout/user-runners`, `/var/lib/anxious-lookout/issue16-d4`, `/var/lib/anxious-lookout/runner-rehearsal`;
   - containerd image refs for runner/broker images (`k3s ctr -n k8s.io images ls`).
4. Database (psql in `postgres-0`, read-only statements):
   - `SELECT version_num FROM research.alembic_version` (must be `0011_ui_feedback`; anything else stops);
   - the counts 0012 will print: conversations, document_proposals, post_proposals, `post_markdown_backups WHERE storage_table='post_proposals'`;
   - runner schemas present (`pg_namespace`);
   - the three runner roles with their attributes;
   - **their login members** (`pg_auth_members` → `rolname`, `rolcanlogin`): these stay after 0012 and are dropped in ④;
   - `pg_shdepend` rows for the three roles, **per database**. 0012 refuses on any dependency in any database, so a non-zero row here is fixed (by review) before the gate;
   - `SELECT datname FROM pg_database`.

## ① Deployment patch, then ② image switch: one window

① and ② run back to back in one work window, web included. Between them, the old web still shows the chatbot button and the patched old API cannot run a chatbot turn: **the button is visible but fails.** That is the state left if the window stops or rolls back to R1 after ①. Announce the window; do not end it between ① and ②.

① (the patch is itself a rollout of the old image on a new spec):
1. `umask 077`. Use the `$W/live/api-patch.json` from ⓪. If ⓪ is older than the window, take a new dump and render again: the patch tests `metadata.uid`, `metadata.resourceVersion` and every array it replaces, and refuses if anything moved.
2. `$K -n m2-hosting patch deployment api --type=json --patch-file $W/live/api-patch.json --dry-run=server -o json > $W/w1/api-dry.json`
   then `python3 -I -B backend/ops/api_env_patch.py verify $W/live/api-before.json $W/w1/api-dry.json --expect patch --enable <flag>`. It must print `pass: true`; anything else names the unexpected paths, never their values.
3. The same patch without `--dry-run`, then `rollout status deployment/api --timeout=300s`, then dump → `api-patched.json` and `verify` it as in 2.
4. Checks on the **old image, patched spec, 0011**:
   - one Ready api Pod, restarts 0;
   - `/readyz` 200;
   - a human write: create, then CAS PATCH with `Origin` and `expectedVersion`, a stale version is 409, read back;
   - PAT read and write on an HTTPS origin (production; on the development VM the flag is false and the PAT route is 404).

② immediately after:
1. Import and check the release images (RELEASE-ROUNDTRIP.md).
2. `IMAGE=<new api ref> bash infra/hosting/render-image-patch.sh api` → server dry-run → `verify api-patched.json <dry> --expect image --image <ref>` → apply → `rollout status` → dump `api-new.json` → verify again.
3. The same for `web` with its own image. The web Deployment has no #124 spec change.
4. Checks (new images, still 0011; the image serves 0011 and 0012):
   - `/api/version` shows the release SHA;
   - `/readyz` 200;
   - removed routes are 404 (`/api/research/conversations`, `/api/research/proposals`, `/api/internal/research/tools`);
   - the human write as in ①4;
   - PAT read and write (HTTPS origin);
   - the web root 200 with no chatbot entry (front's check list).

### Rollback while the database is still 0011

The old image accepts only research revision `0011_ui_feedback`, so these exist **only before 0012.** After 0012 there is no image rollback; see "Incident after 0012".

- **R1, old images on the patched spec** (the state after ①): `render-image-patch.sh` with the current-image refs recorded in ⓪, for api and web; `verify --expect image`; then the ①4 checks.
- **R2, the pre-window spec**:
  1. `python3 -I -B backend/ops/api_env_patch.py restore $W/live/api-before.json <current dump> > $W/r2/restore.json`. The JSON patch tests the current uid and resourceVersion, then puts back the saved pod template exactly: runner initContainer, volumes, env and old image.
  2. Server dry-run, then `verify <current> <dry> --expect restore --original $W/live/api-before.json`, then apply.
  3. Web back with `render-image-patch.sh` and its old ref.
  4. R2 needs what the old spec mounts: Secret `hosting-runner-pool-v2` and the old images. ④ removes them only after 0012.
- Development VM: run R1 and R2 for real (with the ①4 checks after each), then go forward again through ① and ②, before production starts.

## ③ Stop writes, paired backup, candidate check

Writers stay stopped from the start of ③ until the resume point.

1. **Stop every writer:**
   - runner writers: `systemctl stop` the `issue16-*` timers listed in ⓪, then their services. Then `systemctl is-active` reports `inactive` for every unit in the ⓪ list (including `issue16-controller.timer` and `issue16-controller.service`). Units stay installed until ④.
   - Any runner-control Deployment from ⓪: `scale --replicas=0`.
   - Site writes: `$K -n m2-hosting scale deployment api --replicas=0`, then wait until no `app=hosting-api` Pod remains. The web stays up and shows that the API is unavailable; announce this.
   - Drained: in `postgres-0`, `SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()` is 0. Repeat after 30 s. Record the time as **Q**.
2. **DB dump:** `bash infra/hosting/db-backup.sh k3s $W/backup/db.dump` (full database, `--no-owner --no-privileges`, checksum file).
3. **Row digests at Q:**
   - `$K -n m2-hosting exec -i postgres-0 -c postgres -- psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d hosting < infra/hosting/issue124-table-hashes.sql > $W/backup/rows-live.txt`.
   - The output is one line per table (`schema.table|rows|md5`), across every schema.
4. **Image copy at Q:**
   - `API_IMAGE=<new api ref> bash infra/hosting/render-issue124-pod.sh live | $K apply -f -`, then wait for Ready. The Pod mounts `hosting-post-images` read-only.
   - `exec issue124-images-live -- python -B -m ops.post_image_inventory > $W/backup/inventory.json`. Any missing or corrupt bytes fail here.
   - `exec issue124-images-live -- tar --numeric-owner -C /var/lib/posts/images -cf - . > $W/backup/images.tar`.
   - Manifest: `exec … -- sh -c 'cd /var/lib/posts/images && find . -printf "%P\t%y\t%U:%G\t%m\t%s\n" | LC_ALL=C sort' > files-live.txt`.
   - Hashes: `… find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2 > sha-live.txt`.
   - `sha256sum` of every backup file → `$W/backup/SHA256SUMS`.
   - Delete the Pod.
   - **A failure in 2, 3 or 4 invalidates the whole pair.** Never keep a DB-only or images-only backup as the recovery point.
5. **Candidate pair (writers still stopped):**
   - DB: `createdb restore_124_<run-id>` in `postgres-0`, then `pg_restore -U postgres -d restore_124_<run-id> --no-owner --no-privileges --exit-on-error --single-transaction < db.dump`.
   - Row digests of the candidate **before** grants are reapplied (that step revokes sessions): `rows-candidate.txt` must equal `rows-live.txt`.
   - New PVC `hosting-post-images-restore-<run-id>` with the same storageClass and size as `hosting-post-images` (from ⓪).
   - `API_IMAGE=… CANDIDATE_PVC=… bash infra/hosting/render-issue124-pod.sh candidate | $K apply -f -`.
   - `exec -i … -- tar --numeric-owner -xpf - -C /var/lib/posts/images < images.tar`.
   - The candidate's `files-*.txt` and `sha-*.txt` must equal the live ones.
   - Copy `inventory.json` to the Pod's `/tmp`, then `exec … -- python -B -m ops.issue124_candidate --database restore_124_<run-id> --marker 0011_ui_feedback --inventory /tmp/inventory.json --confirm-isolated-candidate`. This runs the existing `restore_candidate` (reviewed grants), then, **as the API role**, checks the schema, readiness and the image inventory against the copy. It must print `"pass": true`.
   - Keep the candidate DB, PVC and Pod spec until PM closes #124. They are the restore target if 0012 goes wrong.
   - The pair passes only when DB and images both pass. An incident switch moves both together (POSTS.md "Isolated restore before cutover"). Never mix generations.

## GATE: one approval for every irreversible item

Production stops here for one approval from the user via PM. The packet shows real names and counts from ⓪ and ③, not expectations:
- the backup identity: run-id, Q, `SHA256SUMS`, the candidate pass line;
- the 0012 counts from ⓪4;
- runner schemas and roles;
- login members;
- `pg_shdepend` per database, all 0;
- every ✗ item in ④ with its name and count or size.

Nothing in 0012 or in ④'s ✗ items runs without this approval. An item that appears later and is not in the packet needs a new approval.

## 0012 and resume

1. `REVISION=0012_remove_chatbot API_IMAGE=<new api ref> bash infra/hosting/render-migration.sh | $K apply -f -`. Job `research-alembic-0012`, ops credentials, `lock_timeout` 10 s, one transaction.
   - Wait for completion.
   - The Job log line `0012_remove_chatbot removed: …` must match the ⓪4 counts.
   - A failed Job changed nothing (the transaction rolls back): stop and report. The writers are still stopped and the pair is intact.
2. Read only: the marker is `0012_remove_chatbot`, the runner schemas and the three roles are absent, and `post_markdown_backups` has no `post_proposals` row.
3. **Resume point R:** `scale deployment api --replicas=1`. Writes resume when that Pod is Ready. Record R. Then check at once:
   - `/readyz` 200;
   - the ② checks;
   - an existing post image still served;
   - `exec deploy/api -- python -B -m ops.post_image_inventory --expected /tmp/inventory.json` (with the ③ inventory copied in): images equal, since 0012 touches no image file.
   If a check fails, scale api to 0 again, which stops writes, and go to "Incident after 0012".
4. Runner writers stay stopped. ④ removes them.

### Incident after 0012

- **Before R** (writers never resumed): switch to the ③ candidate pair as one unit (POSTS.md). The site returns to its state at Q at 0011. The old images can serve it, and nothing written by users is lost.
- **After R:**
  1. Scale api to 0.
  2. Take a new full pair of the failed state with ③2–4 into a new `$W`. Never overwrite.
  3. List what changed after R from that pair: rows in `auth.*` and `research.*` with creation or update times after R, and image IDs in its inventory that are not in the ③ inventory.
  4. Then switch to the ③ pair.
  - Changes made after R are **not merged automatically**. PM and the user decide which to re-enter by hand, and participants are told which window was lost. The failed-state pair is kept.

## ④ Cleanup (after R; ✗ = irreversible, needs the gate)

Each ✗ item shows its ⓪ name and count in the gate packet. Run them in this order:
1. ✗ Disable and remove the `issue16-*` units and their unit files (stopped since ③).
2. ✗ Drop the runner **login** roles from ⓪4. After 0012 they have no membership. `DROP ROLE` refuses if anything still depends on them.
3. ✗ Delete the runner namespaces from ⓪3 (`codex-runner`, `codex-runner-rehearsal`, `runner-control`, `codex-broker`, whichever exist).
4. ✗ After that, delete the PVs left from those namespaces' claims, and their OpenEBS `LVMVolume`s. Only after rechecking that no Pod or PVC anywhere refers to them, and that none is claimed from `m2-hosting`.
5. ✗ Delete the runner/broker cluster-scoped RBAC and policies from ⓪3.
6. ✗ Delete Secret `hosting-runner-pool-v2` and the runner/broker images. This ends R2, which is already impossible after 0012.
7. ✗ Node paths from ⓪3. They hold per-user runner homes and may hold personal credentials. The gate decides between deleting without copying (default) and a private archive first. Never send their contents anywhere.
8. Chatbot keys left in ConfigMap `hosting-config` (names from ⓪): remove the keys. The api no longer reads them; the values are recorded in `$W/live`.

Keep all backups, the ③ pair and the candidate until PM closes #124.

## Files

- `infra/hosting/render-api-env.sh` → `backend/ops/api_env_patch.py` (`render`, `restore`, `verify`). Standard library only; reads saved dumps; no cluster access.
- `infra/hosting/render-issue124-pod.sh` (`live` / `candidate` operator Pods) and `backend/ops/issue124_candidate.py`.
- `infra/hosting/issue124-table-hashes.sql` (row digests, read only).
- Existing: `render-image-patch.sh`, `render-migration.sh` (`REVISION=0012_remove_chatbot`), `db-backup.sh`, `ops.post_image_inventory`, `app.restore_research`.
