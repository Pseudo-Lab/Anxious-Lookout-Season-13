#!/usr/bin/env bash
# #106. Emit only, for ATTACHMENTS.md. Never contains a credential: the keys stay in Secret hosting-attachments.
#   enable     strategic merge patch of the api Deployment: store settings, mounted keys, 80 MiB upload spool
#   disable    the patch that removes exactly those again (attachments are off, all data stays)
#   check      Job: put, read, list and delete one small object (no database, before `enable`)
#   inventory  Job: read-only comparison of the ledger and the bucket (works while the api has no store)
set -euo pipefail
mode=${1:?Use enable, disable, check or inventory}
[[ $# == 1 ]] || exit 1
case "$mode" in enable|disable|check|inventory) ;; *) exit 1 ;; esac
names=(ATTACHMENT_STORE ATTACHMENT_ENDPOINT ATTACHMENT_REGION ATTACHMENT_BUCKET ATTACHMENT_ACCESS_KEY_FILE ATTACHMENT_SECRET_KEY_FILE ATTACHMENT_TOTAL_BYTES ATTACHMENT_SPOOL_DIR)
join() { local IFS=,; printf '%s' "$*"; }
if [[ "$mode" == disable ]]; then
  env_items=()
  for name in "${names[@]}"; do env_items+=("{\"name\":\"$name\",\"\$patch\":\"delete\"}"); done
  mounts='{"mountPath":"/run/attachments","$patch":"delete"},{"mountPath":"/var/spool/attachments","$patch":"delete"}'
  volumes='{"name":"attachment-keys","$patch":"delete"},{"name":"attachment-spool","$patch":"delete"}'
else
  : "${ATTACHMENT_ENDPOINT:?Set the https S3-compatible endpoint origin}"
  : "${ATTACHMENT_REGION:?Set the bucket region}"
  : "${ATTACHMENT_BUCKET:?Set the bucket name}"
  total=${ATTACHMENT_TOTAL_BYTES:-10000000000}
  [[ "$ATTACHMENT_ENDPOINT" =~ ^https://[a-z0-9.-]+$ ]] || { echo 'An https origin without path or port is required' >&2; exit 1; }
  [[ "$ATTACHMENT_REGION" =~ ^[a-z0-9-]{1,40}$ && "$ATTACHMENT_BUCKET" =~ ^[A-Za-z0-9._-]{1,255}$ && "$total" =~ ^[1-9][0-9]{0,14}$ ]] || { echo 'Invalid region, bucket or total' >&2; exit 1; }
  values=(oci "$ATTACHMENT_ENDPOINT" "$ATTACHMENT_REGION" "$ATTACHMENT_BUCKET" /run/attachments/access-key /run/attachments/secret-key "$total" /var/spool/attachments)
  env_items=()
  for index in "${!names[@]}"; do env_items+=("{\"name\":\"${names[$index]}\",\"value\":\"${values[$index]}\"}"); done
  mounts='{"name":"attachment-keys","mountPath":"/run/attachments","readOnly":true},{"name":"attachment-spool","mountPath":"/var/spool/attachments"}'
  volumes='{"name":"attachment-keys","secret":{"secretName":"hosting-attachments","defaultMode":288}},{"name":"attachment-spool","emptyDir":{"sizeLimit":"80Mi"}}'
fi
if [[ "$mode" == enable || "$mode" == disable ]]; then
  printf '{"spec":{"template":{"spec":{"containers":[{"name":"api","env":[%s],"volumeMounts":[%s]}],"volumes":[%s]}}}}\n' \
    "$(join "${env_items[@]}")" "$mounts" "$volumes"
  exit 0
fi
: "${API_IMAGE:?Set immutable API image}"
[[ "$API_IMAGE" =~ ^[a-zA-Z0-9._/:-]+@sha256:[0-9a-f]{64}$ ]] || exit 1
module=attachment_store_check
if [[ "$mode" == inventory ]]; then
  module=attachment_inventory
  env_items+=('{"name":"DATABASE_URL_FILE","value":"/run/secrets/database-url"}')
  mounts+=',{"name":"credentials","mountPath":"/run/secrets","readOnly":true}'
  volumes+=',{"name":"credentials","secret":{"secretName":"hosting-api","defaultMode":288,"items":[{"key":"database-url","path":"database-url"}]}}'
fi
cat <<YAML
apiVersion: batch/v1
kind: Job
metadata:
  name: attachments-$mode
  namespace: m2-hosting
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 600
  template:
    metadata:
      labels: {app: hosting-ops}
    spec:
      restartPolicy: Never
      serviceAccountName: hosting
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        runAsGroup: 10001
        fsGroup: 10001
        seccompProfile: {type: RuntimeDefault}
      containers:
        - name: $mode
          image: $API_IMAGE
          command: [python, -m, ops.$module]
          env: [$(join "${env_items[@]}")]
          volumeMounts: [$mounts]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities: {drop: [ALL]}
          resources:
            requests: {cpu: 25m, memory: 64Mi}
            limits: {cpu: 200m, memory: 192Mi}
      volumes: [$volumes]
YAML
