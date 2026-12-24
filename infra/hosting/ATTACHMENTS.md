# #106 PDF attachments: preparation, production order and recovery

Original files live in one private Oracle Object Storage bucket. The database holds their ledger, names, page texts and
hashes. Research revision `0014_material_attachments` adds three tables and changes no existing one.
Like every procedure here, PM/the operator runs it after the user decides; the scripts only emit. No step has been run
against a real Oracle account yet.

`$K` is `/usr/local/bin/k3s kubectl -n m2-hosting`; `$W` is a private 0700 directory of this run (`umask 077`). Never print a key.

**Two independent parts.** Part A brings the new code and schema; attachments stay off and everything else works. Part B
turns them on. B can wait as long as needed.

## A. Images and migration

| Image | Serves research revision |
|---|---|
| #137 (comments) | `0011`–`0013`. **Not ready on `0014`** |
| #106 | `0011`–`0014`. Before 0014, or without a store, attachments are off |

1. **Read only:** `SELECT version_num FROM research.alembic_version`, and the current api and web image references. Record them.
2. **Backup:** `bash infra/hosting/db-backup.sh k3s $W/db.dump`. Check it with its checksum file.
3. **Images:** `IMAGE=<new ref> bash infra/hosting/render-image-patch.sh api` (then `web`), applied as in RELEASE-ROUNDTRIP.md.
4. **0013,** if the marker is still `0012_remove_chatbot`: steps 4–6 of [POST-COMMENTS.md](POST-COMMENTS.md) with this same image.
5. **Checks at 0013:** `/api/health` 200, an existing material opens and saves, a public document opens. A failure here: put the
   recorded images back if they serve the marker (table above).
6. **0014:** `REVISION=0014_material_attachments API_IMAGE=<new api ref> bash infra/hosting/render-migration.sh | $K apply -f -`;
   wait for Job `research-alembic-0014`. It is one transaction with `lock_timeout` 10 s. A failed Job changed nothing: read its
   log, delete the Job, and run it again after the cause is clear.
7. **Checks at 0014:** the marker, `/api/health` 200, a material opens and shows **no** attachment
   section (the web hides it while attachments are off), and the editors have no button for page references.

**After 0014 the earlier images cannot serve the database.** Fix problems with a new 0014-compatible image; never downgrade.

## B. Turn attachments on

### B1. Prepare Oracle (the user, once)

| What | Value |
|---|---|
| Bucket | private (`NoPublicAccess`), Standard tier, **versioning Disabled**, no lifecycle or replication rule, in the site's region |
| Group and user | one group with one user only for this service: no console password, no other group |
| Policy | the statement below, and nothing else for that group |
| Key | one Customer Secret Key of that user |

```sh
oci os bucket create --compartment-id <compartment OCID> --name <bucket> --public-access-type NoPublicAccess --versioning Disabled
```

```
Allow group <group> to manage objects in compartment <compartment> where all {target.bucket.name='<bucket>', any {request.permission='OBJECT_CREATE', request.permission='OBJECT_READ', request.permission='OBJECT_INSPECT', request.permission='OBJECT_DELETE'}}
```

- `OBJECT_OVERWRITE` is left out on purpose: the service never overwrites. A leaked key can still delete and re-create objects.
- Versioning must stay off: it would keep deleted files and use space that the service does not count.
- Free allowance (Oracle's page, read 2026-12-24): 20 GB over all tiers for a free-only account; 10 GB for each of Standard,
  Infrequent Access and Archive for a paid account; 50,000 requests a month. An upload is one or two requests, a download one.

```sh
umask 077
oci iam customer-secret-key create --display-name attachments-<date> --user-id <service user OCID> > $W/key.json
```

The answer holds the access key (`id`) and the secret key (`key`), and Oracle never shows the secret again. Put each alone into
`$W/access-key` and `$W/secret-key` with an editor, create the Secret, then delete the three files:

```sh
$K create secret generic hosting-attachments --from-file=access-key=$W/access-key --from-file=secret-key=$W/secret-key
```

### B2. Check the connection

```sh
export API_IMAGE=<running api ref> ATTACHMENT_REGION=<region> ATTACHMENT_BUCKET=<bucket>
export ATTACHMENT_ENDPOINT=https://<object storage namespace>.compat.objectstorage.<region>.oci.customer-oci.com
bash infra/hosting/render-attachments.sh check | $K apply -f -
$K wait --for=condition=complete --timeout=120s job/attachments-check; $K logs job/attachments-check; $K delete job attachments-check
```

Expect `put`, `size`, `get`, `list` and `delete`, each `ok`. This is the first proof that Oracle accepts the signature, the region
name and the policy. If it fails, stop: `status 403` is the key, region or policy; `bucket` is its name or compartment;
`unreachable` is the address or the network. A failed run names the object that may remain.

### B3. Check Traefik's time limit for requests (decide before opening)

Traefik ends a request whose body takes longer than the entrypoint's `readTimeout`. The documented default is 60 s, so a line
slower than about 2.8 Mbps can never upload 20 MiB, and the screen shows only a lost connection. The API itself allows 300 s.

**First find the entrypoint that serves the API.** In production it is `websecure`: IngressRoute `hosting-root-https-v1` (#7,
`infra/k3s/PARITY.md` "m2-hosting public routing"). `web` there only redirects to HTTPS and has no `/api` route, so a change of
`web` would interrupt every service and help nobody. `render.sh` describes another setup (HTTP on `web`); do not go by it.

```sh
# Read only. Take the entrypoint of the route whose match has PathPrefix(`/api/`) without a leading "!".
$K get ingressroutes.traefik.io -o custom-columns='NAME:.metadata.name,ENTRYPOINTS:.spec.entryPoints,MATCH:.spec.routes[*].match'
# Read only. The current limits.
/usr/local/bin/k3s kubectl -n kube-system get deployment traefik -o jsonpath='{.spec.template.spec.containers[0].args}'
/usr/local/bin/k3s kubectl -n kube-system get helmchartconfig traefik -o yaml
```

Look for `respondingTimeouts.readTimeout` of that entrypoint, in any letter case; without it the default applies. If the first command
shows another entrypoint than `websecure`, stop and update this page. To raise the limit, add this argument to `additionalArguments`
in the `valuesContent` of the HelmChartConfig, keeping everything that is already there:

```
--entryPoints.websecure.transport.respondingTimeouts.readTimeout=300s
```

**Scope:** `websecure` is shared by every HTTPS service on this cluster. The change restarts Traefik (a short interruption for all
services, HTTP included) and lets slow clients hold an HTTPS connection longer. It needs its own approval. Leaving it at 60 s is
possible; then tell users about slow lines.

### B4. Switch on

1. `$K get deployment api -o yaml > $W/api-before.yaml`.
2. `bash infra/hosting/render-attachments.sh enable > $W/enable.json`, then
   `$K patch deployment api --type=strategic --patch-file=$W/enable.json --dry-run=server -o yaml` and read the difference:
   eight `ATTACHMENT_*` settings, two mounts, two volumes, nothing else.
3. The same patch without `--dry-run`; wait for the rollout. With a partial or wrong setting the new Pod does not start and the
   old one keeps serving: read its log, then patch again.
4. **Checks:** on a material of your own, upload a PDF, download it and compare it, delete it. Then
   `$K exec deploy/api -- python -m ops.attachment_inventory`: exit 0, `objects` equal to `ledger`.

**Limits:** `ATTACHMENT_TOTAL_BYTES` (default 10,000,000,000) is the total of all originals, uploads in progress and files waiting for
deletion included. Change it with the same patch. `ATTACHMENT_TEXT_TOTAL_BYTES` limits the page texts in the
database; the renderer leaves it at the default of the code (`backend/app/attachment_store.py`).

**Switch off:** `bash infra/hosting/render-attachments.sh disable`, applied the same way. No data is lost, but
**users lose sight of it:** the web hides the whole attachment section, so nobody can see the list, download or delete there until
attachments are on again. Tell them before switching off. The API still lists names and accepts a deletion; the file then stays in the
bucket until attachments are on and the next cleanup runs.

## C. Regular work (weekly)

```sh
$K exec deploy/api -- python -m ops.attachment_inventory --clean
```

Uploads and deletions clean up after themselves, but the last one before a quiet time may leave something behind, and it counts
towards the total until it is gone. The output has ids and sizes only.

| Field | Meaning | Action |
|---|---|---|
| `missing`, `sizeMismatch` (exit 2) | the ledger has a file that the bucket does not have, or not as stored | D2. **Do not run the copy with `--delete` first** |
| `withoutLedger` (exit 2) | an attachment without a usable ledger row | a defect: keep everything and report it |
| `unknown` | objects without a ledger row, for example a late upload | look first; `--delete-unknown <ID>` deletes one |
| `cleanupDue` | ended uploads and deleted files | 0 after `--clean`; if it stays, the store refused: see the api log |

### Copy of the originals

**The database backup does not contain the files.** Without a copy, a lost bucket is lost for good. Choose one:

| Copy | Cost |
|---|---|
| **Outside Oracle, on a disk of the operator (recommended)** | up to the total limit on that disk; the monthly requests of listing and copying |
| Infrequent Access bucket of a paid account | its own 10 GB allowance; check retrieval fees and the minimum storage time first |
| A second Standard bucket | counts together with the originals: lower `ATTACHMENT_TOTAL_BYTES` to 5,000,000,000 |

Use an operator credential, never the service's key, and run it weekly right after `--clean`, only when `missing` and `sizeMismatch` are empty:

```sh
oci os object sync --bucket-name <bucket> --dest-dir /PRIVATE/attachments --delete --dry-run   # read what it would delete
oci os object sync --bucket-name <bucket> --dest-dir /PRIVATE/attachments --delete
$K exec deploy/api -- python -m ops.attachment_inventory --manifest > /PRIVATE/attachments.sha256
(cd /PRIVATE/attachments && sha256sum --quiet -c ../attachments.sha256)
```

- `--delete` removes files that users deleted, so with a weekly copy a deleted original remains **at most 7 days**. If the dry run lists
  far more than the week's deletions, stop: the bucket may have lost files.
- Keep one copy only. A file uploaded between the two commands is missing from the check once; it is in the next copy.
- Names, page texts and tombstones stay in each database backup until that backup is deleted.

### Key rotation

The key never expires. Rotate it yearly, and at once if it may have leaked. A user can hold two keys, so there is no interruption:
create the second key (B1), replace the Secret's two values, `$K rollout restart deployment api`, run B2, upload and download one file,
then `oci iam customer-secret-key delete --customer-secret-key-id <old access key> --user-id <service user OCID>`.
After a leak, delete the old key first (attachments fail until the new one is in place), then compare the bucket with C and the copy.

## D. Recovery

### D1. Restore the database to an earlier time

> A restored ledger is older than the bucket, and its cleanup would delete live files. **Restore rehearsals run without any store
> setting**, and the bucket is copied before a restored database gets one.

1. `disable` (B4), then restore with `app.restore_research` into an isolated candidate as in `backend/RECOVERY.md`. It reapplies the 0014 grants.
2. Copy the bucket once more to a **new** directory, without `--delete`.
3. With the restored database in place and attachments still off:
   `bash infra/hosting/render-attachments.sh inventory | $K apply -f -`, read its log, delete the Job.
   - `unknown`: uploaded after the backup. Their names are gone from the database. Keep them until the owners have uploaded again, then
     delete them one by one, or keep the copy and delete them.
   - `missing`: deleted by users after the backup, and visible again now. Tell the owners to delete them again, or restore the file (D2).
4. `enable`, then C.

### D2. Bring back missing or damaged files

For each id in `missing`, from a copy whose checksum matched. The name of the object is the id; it must not exist yet:

```sh
sha256sum /PRIVATE/attachments/<id>      # equals the line of <id> in the manifest
oci os object put --bucket-name <bucket> --name <id> --file /PRIVATE/attachments/<id> --content-type application/pdf --no-overwrite
```

For an id in `sizeMismatch`, or a download that always breaks off (the stored bytes no longer match their hash), first keep the damaged object
elsewhere, delete it with the operator credential, then put the copy. Without a copy the file is lost: the owner deletes the attachment and
uploads it again. References to the old one show as deleted.
