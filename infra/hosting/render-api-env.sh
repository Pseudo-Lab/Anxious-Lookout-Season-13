#!/usr/bin/env bash
# #124 B5. Emit only: the JSON patch that removes the chatbot runner parts from the saved api Deployment.
# Input: the live dumps of the api Deployment and of ConfigMap hosting-config, both required (review B5 r1: the
# render.sh template keeps envFrom: hosting-config, and the same ConfigMap dump also goes to every verify --expect patch).
# The patch first tests metadata.uid, metadata.resourceVersion and every array it replaces, so a changed
# Deployment refuses instead of being overwritten. It changes only the api env (chatbot keys out; the
# RESEARCH_AGENT_API_ENABLE literal must equal the input) and the named runner initContainers/volumes/mounts.
# Never applies anything and needs no credentials. Summary (names only) goes to stderr.
set -euo pipefail
umask 077
: "${RESEARCH_AGENT_API_ENABLE:?Set RESEARCH_AGENT_API_ENABLE=true|false (the value the live Deployment already has)}"
[[ "$RESEARCH_AGENT_API_ENABLE" == true || "$RESEARCH_AGENT_API_ENABLE" == false ]] || exit 1
deployment=${1:?Provide the saved api Deployment JSON}
configmap=${2:?Provide the saved hosting-config ConfigMap JSON}
[[ $# == 2 ]] || exit 1
here=$(dirname -- "$(readlink -f -- "$0")")
tool="$here/../../backend/ops/api_env_patch.py"
[[ -f "$tool" && ! -L "$tool" ]] || { echo 'backend/ops/api_env_patch.py is required beside infra/hosting' >&2; exit 1; }
exec python3 -I -B "$tool" render "$RESEARCH_AGENT_API_ENABLE" "$deployment" "$configmap"
