# #134 H1: production-node hotfix for local-path cleanup

This is an ops hotfix authored on the production node under the hotfix carve-out (user decision H1, 2026-12-14, #134). It adds two things to `infra/k3s/LOCAL-PATH-SELINUX.md` (main 0a4724e):
- **D:** a diagnosis that can see what E1 could not;
- **N:** a way to end the check namespace that E4 deletes.

`backend/ops` is not changed.

## What production showed

Run r202612131021:
- **E1 gave `NOT SHOWN`** ([issuecomment-7672488902](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/134#issuecomment-7672488902)).
  - The delete helper ran 13 ms as `container_t:s0:c324,c412` and exited 1. Its log was empty. The volume was `s0:c84,c560`.
  - `ausearch` held no denial from it.
  - A denial that a dontaudit rule silences is not audited. The loaded policy has 8756 dontaudit rules.
- **The check namespace stayed `Terminating`** with no content left ([issuecomment-7683257166](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/134#issuecomment-7683257166)).
  - `v1beta1.metrics.k8s.io` has been `Available=False (MissingEndpoints)` since 2026-10-17, because metrics-server gets `no route to host` on kubelet TCP 10250 (#13).
  - `issue124_finalize_ns.py` accepts only the #124 runner namespaces.

## Files

| File | What it does |
| --- | --- |
| `dontaudit.py` | `state` / `disable` / `restore`: records the loaded Dontaudit count, then runs `semodule -DB`, then `semodule -B`, and proves each step with `seinfo`. |
| `avc_window.py` | Lists the denials whose source context is exactly the helper container's label, within its run (±2 s). Verdict: `MCS` rc 0, `OTHER` rc 1, `NONE` rc 2, `REFUSED` rc 3. |
| `diag-e1.sh` | Runs E1 1–5 once inside the dontaudit window, which a trap always closes. Then runs `avc_window.py` and `cause`. |
| `finalize_check_ns.py` | A port of `backend/ops/issue124_finalize_ns.py` that accepts only `issue134-check-r<12 digits>` namespaces carrying `app.kubernetes.io/part-of=issue134-check`. All of the original's proofs are kept. |
| `test_*.py`, `fixtures/`, `harness.sh` | Unit tests on E1's production records. `harness.sh` runs them on alpine 3.20 and 3.15. |

## Install

1. Install from the pushed commit into `/root/issue134/h1` (mode 0700, files 0600), with `sha256sum -c` against the hashes recorded in #134.
2. Check that the reviewed `/root/issue134/issue134_localpath.py` still has hash `2a305291…`.

## D. Diagnosis (production change, user approval)

`bash /root/issue134/h1/diag-e1.sh <new run id>`

**What the window changes.** `semodule -DB` removes only the dontaudit rules, so nothing is allowed that was not allowed before. The audit log becomes louder until `restore` proves the recorded count again.

**Steps.** The script runs E1 1–5 on a new `issue134-check-<run id>` namespace, `probe-a` and `writer-a`, exactly as the runbook does. It fixes `findmnt`'s padding (see the runbook).

**Verdicts:**
- **`avc_window` `MCS`, rc 0:** the cause is shown. The helper's own enforced denial is on the volume's level.
  - Under H1 this replaces `cause`, which also requires a `Permission denied` line in a log that stays empty.
  - Go on with C, then E2–E4. `probe-a`'s PV is the one approved PV, given as `<PV>=<UID>` from the script's last line.
- **`OTHER` or `NONE`:** stop. Report the listed denials. C is not applied. `probe-a`'s PV goes to F.
- **`restore` not rc 0:** stop everything and report. The node is left without dontaudit rules, which is noisy but not more permissive. The user decides.

## N. Ending a check namespace (production change, user approval)

Use it after E4's `delete namespace` (or after F in a stopped run), once the namespace is `Terminating` with nothing left in it:

```sh
NSUID=$(/usr/local/bin/k3s kubectl get ns <ns> -o jsonpath='{.metadata.uid}')
python3 -I -B /root/issue134/h1/finalize_check_ns.py <ns> "$NSUID"; echo "rc=$?"
```

The rc values are the original tool's: 0 done; 3 refused, nothing changed; 4 every call 409, nothing changed; 5 or 8 stop, do not rerun.
