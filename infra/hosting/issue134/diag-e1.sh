#!/bin/bash
# #134 H1: E1 of infra/k3s/LOCAL-PATH-SELINUX.md, run once inside a window without dontaudit rules.
# usage (root, on the node): bash diag-e1.sh RUN_ID      RUN_ID = r + YYYYMMDDhhmm, a new run
# Tools: $T = the reviewed /root/issue134/issue134_localpath.py, $H = this hotfix installed in /root/issue134/h1.
# The dontaudit window is always closed (trap): restore runs on every exit once the state was recorded.
# Ends with avc_window.py's verdict (rc 0 MCS / 1 OTHER / 2 NONE / 3 REFUSED) and the restore result.
set -u; umask 077
RID=${1:-}; [[ "$RID" =~ ^r[0-9]{12}$ ]] || { echo "usage: diag-e1.sh rYYYYMMDDhhmm"; exit 2; }
K="/usr/local/bin/k3s kubectl"; T="python3 -I -B /root/issue134/issue134_localpath.py"; H=/root/issue134/h1
W=/root/issue134/$RID; NS=issue134-check-$RID; E=$W/e/a
mkdir -- "$W" && mkdir -p -- "$W/b" "$W/c" "$W/r" "$W/e" "$W/f" "$W/d" || { echo "run dir exists or mkdir failed"; exit 2; }
python3 -I -B $H/dontaudit.py state $W/d/state; rc=$?; echo "state rc=$rc"; [ $rc = 0 ] || exit 1
closed=0
close() { [ $closed = 1 ] && return; closed=1; python3 -I -B $H/dontaudit.py restore $W/d/state > $W/d/restore.txt; echo "restore rc=$? $(cat $W/d/restore.txt)"; }
trap close EXIT
python3 -I -B $H/dontaudit.py disable $W/d/state; rc=$?; echo "disable rc=$rc"; [ $rc = 0 ] || exit 1
# E1 1-3
$T probe $RID a $E; echo "probe rc=$?"; cd $E || exit 1
$K create -f namespace.json && $K create -f pvc.json && $K create -f pod.json; echo "create rc=$?"
$K -n $NS wait --for=jsonpath='{.status.phase}'=Succeeded pod/writer-a --timeout=180s; rc=$?; echo "writer rc=$rc"; [ $rc = 0 ] || exit 1
PV=$($K -n $NS get pvc probe-a -o jsonpath='{.spec.volumeName}'); $K get pv "$PV" -o json > pv.json; echo "pv rc=$? $PV"
DIR=$(jq -r .spec.local.path pv.json); stat -c %C "$DIR" > dirctx.txt; echo "dirctx rc=$? $(cat dirctx.txt)"
MM=$(findmnt -n -o MAJ:MIN --target "$DIR" | tr -d ' ') && D=$(readlink -e "/sys/dev/block/$MM") \
  && { printf 'dev %s\n' "${D##*/}"; find "$DIR" -xdev -printf 'ino %i\n'; } > volid.txt; echo "volid rc=$?"
# E1 4-5
$K -n $NS delete pod writer-a --wait=true; echo "writer delete rc=$?"
PUID=$($K -n $NS get pvc probe-a -o jsonpath='{.metadata.uid}')
printf '{"kind":"DeleteOptions","apiVersion":"v1","preconditions":{"uid":"%s"}}' "$PUID" | $K delete --raw /api/v1/namespaces/$NS/persistentvolumeclaims/probe-a -f - >/dev/null; echo "pvc delete rc=$?"
ph=""; for i in $(seq 1 50); do
  if $K -n kube-system get pod helper-pod-delete-$PV -o json > helper.json 2>/dev/null; then
    ph=$(jq -r .status.phase helper.json); { [ "$ph" = Failed ] || [ "$ph" = Succeeded ]; } && break; fi; sleep 2; done
echo "helper phase=$ph"
$K -n kube-system logs helper-pod-delete-$PV > helper.log 2>&1; echo "log rc=$? bytes=$(wc -c < helper.log)"
$K -n kube-system get events --field-selector involvedObject.name=helper-pod-delete-$PV -o json > events.json; echo "events rc=$?"
$K -n kube-system logs deployment/local-path-provisioner --since=15m > provisioner.log; echo "provlog rc=$?"
CID=$(jq -r '.status.containerStatuses[0].containerID' helper.json | sed 's#^containerd://##')
/usr/local/bin/k3s crictl inspect "$CID" > inspect.json; echo "inspect rc=$?"
sleep 3; ausearch -m AVC -ts today --input-logs > avc.txt 2> avc.err </dev/null; echo "ausearch rc=$?"
stat -c %C "$DIR" > dirctx-after.txt; echo "dirctx after rc=$? $(cat dirctx-after.txt)"
close
# Verdicts (files only)
python3 -I -B $H/avc_window.py helper.json inspect.json avc.txt dirctx.txt > window.txt; echo "avc_window rc=$?"; cat window.txt
$T cause helper.json helper.log avc.txt dirctx.txt volid.txt inspect.json > cause.txt 2>&1; echo "cause rc=$?"; cat cause.txt
echo "PV=$PV UID=$(jq -r .metadata.uid pv.json)"
