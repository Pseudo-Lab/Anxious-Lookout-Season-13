#!/usr/bin/env bash
# #124 B5. Emit only: one idle operator Pod for the paired backup (REMOVE-CHATBOT.md step 3).
#   live       mounts hosting-post-images READ-ONLY with the API's own Secret (inventory and tar of the live copy)
#   candidate  mounts the new candidate PVC read-write with the hosting-ops Secret (unpack, restore_candidate, checks)
# Label app=hosting-ops is the existing reviewed path to PostgreSQL (hosting-postgres-ingress); the Pod
# serves nothing, mounts no ServiceAccount token and stops itself after one hour.
set -euo pipefail
mode=${1:?Use live or candidate}
: "${API_IMAGE:?Set the immutable API image the API Deployment runs}"
[[ "$API_IMAGE" =~ ^[a-zA-Z0-9._/:-]+@sha256:[0-9a-f]{64}$ ]] || exit 1
case "$mode" in
  live)
    name=issue124-images-live claim=hosting-post-images secret=hosting-api read_only=true
    env='        - {name: DATABASE_URL_FILE, value: /run/secrets/database-url}' ;;
  candidate)
    : "${CANDIDATE_PVC:?Set the new candidate PVC name}"
    [[ "$CANDIDATE_PVC" =~ ^hosting-post-images-restore-[a-z0-9-]+$ ]] || exit 1
    name=issue124-images-candidate claim=$CANDIDATE_PVC secret=hosting-ops read_only=false
    env='        - {name: ADMIN_DATABASE_URL_FILE, value: /run/secrets/database-url}
        - {name: API_DATABASE_PASSWORD_FILE, value: /run/secrets/api-password}' ;;
  *) exit 1 ;;
esac
cat <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: $name
  namespace: m2-hosting
  labels: {app: hosting-ops}
spec:
  restartPolicy: Never
  activeDeadlineSeconds: 3600
  serviceAccountName: hosting
  automountServiceAccountToken: false
  securityContext:
    runAsNonRoot: true
    runAsUser: 10001
    runAsGroup: 10001
    fsGroup: 10001
    fsGroupChangePolicy: OnRootMismatch
    seccompProfile: {type: RuntimeDefault}
  containers:
    - name: ops
      image: $API_IMAGE
      imagePullPolicy: Never
      command: [python, -B, -c, "import time; time.sleep(3500)"]
      env:
        - {name: POST_IMAGE_ROOT, value: /var/lib/posts/images/data}
$env
      volumeMounts:
        - {name: credentials, mountPath: /run/secrets, readOnly: true}
        - {name: images, mountPath: /var/lib/posts/images, readOnly: $read_only}
        - {name: tmp, mountPath: /tmp}
      securityContext:
        allowPrivilegeEscalation: false
        readOnlyRootFilesystem: true
        capabilities: {drop: [ALL]}
      resources:
        requests: {cpu: 25m, memory: 64Mi}
        limits: {cpu: 500m, memory: 256Mi}
  volumes:
    - name: credentials
      secret: {secretName: $secret, defaultMode: 0440}
    - name: images
      persistentVolumeClaim: {claimName: $claim, readOnly: $read_only}
    - name: tmp
      emptyDir: {sizeLimit: 64Mi}
YAML
