# Single-node k3s infrastructure

> **#124 (2026-12-10):** the chatbot, runner, broker and controller are removed from the source. Runner/codex rows and steps below describe objects that stay on the clusters until the #124 cleanup runbook removes them; do not create new ones from this text.

The active network baseline is [issue #13 decision C](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/13#issuecomment-6205986419), dated 2026-10-16. [DEFAULT-ALLOW.md](DEFAULT-ALLOW.md) contains the ordered transition, rollback and live acceptance procedure. Source changes do not establish that the live transition passed. Issue #1 and `VERIFICATION.md` retain historical evidence, including the earlier global isolation policy.

## Layout and installation

- Existing Docker uses its own networks (`172.17.0.0/16`, `172.18.0.0/16`) and data; k3s uses containerd.
- Host VCN: `10.0.0.0/24`; Pods: `10.42.0.0/16`; Services: `10.43.0.0/16`.
- Cilium replaces Flannel and kube-router policy; kube-proxy remains enabled. IPv4 only.
- One node has no high availability; local-path PVCs depend on its disk.
- **local-path on the SELinux-enforcing node (#134):** the packaged provisioner's delete helper cannot remove a used volume (MCS), so a `Delete` PV stays `Released` with its directory. The fix (the helper Pod's level `s0:c0.c1023`, kept by `local-storage.yaml.skip`), its checks, its effect on k3s upgrades and the manual cleanup are in [LOCAL-PATH-SELINUX.md](LOCAL-PATH-SELINUX.md).
- **There is no development cluster.** The x86_64 development VM `anxious-dev` (#48) was deleted on 2026-12-11 with the user's approval (#125). Development and verification run in Docker. No place rehearses these procedures before production, so a procedure's first run on production is its first run on k3s from current source. The VM's build guide `DEV-VM.md` was removed in #125; its last version is in commit c88e9d3. Its node-generic steps are in "New node" and "Site checks" below.
- [PARITY.md](PARITY.md) keeps the production records and recorded decisions, with the development VM's last recorded state as history.

Record routes, Docker health, firewall rules, SELinux/NetworkManager configuration and recovery access before installation. `versions.env` pins versions; install `config.yaml` as `/etc/rancher/k3s/config.yaml` mode 0600, preserve Docker configuration and keep SELinux enforcing with the k3s policy package. Exclude CNI interfaces from NetworkManager management without restarting the remote host connection.

Start k3s and install the pinned Cilium chart using `cilium-values.yaml` and the root-owned kubeconfig. Inspect CNI/IPAM and `allow-localhost: policy`; check node, DNS and Cilium readiness. No public Kubernetes API access, trusted Pod zone, global FORWARD ACCEPT, Docker restart or iptables flush is authorized by this baseline. Traefik/ServiceLB use 80/443; listener health alone does not prove application TLS or availability.

`render-policy.sh` now emits an empty Kubernetes List. It cannot delete existing guards; use the explicit transition procedure. The old templates in `policies/`, `host/firewall-sync.py`, its service/timer, and the issue-1 fixture matrix in `validation/` are historical artifacts, not current installation instructions. Do not reinstall the sync units or apply those policy templates.

## Active network contract

The two CCNPs `anxious-lookout-node-protection` and `anxious-lookout-tenant-boundary`, and m2-hosting CNPs `hosting-boundary` and `hosting-access-web-link-v1`, are removed. Endpoints without another selecting policy use Cilium default allow. This intentionally removes the previous global tenant/node deny guarantee. Inventory other policies rather than assuming all namespaces have no restrictions.

The runner is removed from the source (#124). The `codex-runner` KNP/CNP, `codex-trial` policies and the `runner-subresources` VAP that may still exist on a cluster stay as they are until the #124 cleanup runbook removes them; do not schedule runner workloads or apply runner manifests. m2-hosting is guarded by the three #62 ingress CNPs (`infra/hosting/README.md` "Network policy"). Restricted PSA and non-root workloads remain required. Network policy does not implement application authentication or data ownership.

Firewalld public zone permits Pod CIDR `10.42.0.0/16` to TCP6443 in runtime and permanent configuration. This is the explicit issue-13 user decision superseding the earlier rejection of a Pod CIDR API exception. It grants no other host port and no public internet API access. Both old API and metrics ipset rules and entries and the installed sync script/service/timer are retired. No replacement 10250 grant is added: metrics scraping may fail and must be recorded separately.

## New node

No new node is planned. These steps are what the removed `DEV-VM.md` said for a node installed from current source; [DEFAULT-ALLOW.md](DEFAULT-ALLOW.md) points here. They ran only on the x86_64 development VM (#48 R4, 2026-10-25), so a run on any other node is a first run.

**Docker Engine first, then k3s.** Production record (2026-10-25, read on the OCI node, issue #48 comment "운영 노드 Docker 기록"):

| Item | Production (aarch64) |
| --- | --- |
| Repository | Docker's official RHEL repository `docker-ce-stable` (`https://download.docker.com/linux/rhel/$releasever/$basearch/stable`). The Oracle repositories' docker/podman packages are not used. |
| RPMs | `docker-ce` 29.6.1-1.el9, `docker-ce-cli` 29.6.1-1.el9, `containerd.io` 2.2.5-1.el9, `docker-buildx-plugin` 0.35.0-1.el9, `docker-compose-plugin` 5.3.1-1.el9, `docker-ce-rootless-extras` 29.6.1-1.el9 (installed as a dependency; rootless mode unused: no `slirp4netns`/`fuse-overlayfs`, daemon runs as root) |
| Engine | 29.6.1 (API 1.55), containerd v2.2.5 |
| `/etc/docker/daemon.json` | absent: every daemon setting is the default |
| Storage | `overlayfs`, `driver-type io.containerd.snapshotter.v1` (containerd image store, on by default in 29.x) |
| `docker.service` | enabled, active |

Install the same versions from the same repository, **before k3s**. Do not create `/etc/docker/daemon.json`:

```sh
sudo dnf install -y dnf-plugins-core   # minimal OS has no config-manager
sudo dnf config-manager --add-repo https://download.docker.com/linux/rhel/docker-ce.repo
sudo dnf install docker-ce-29.6.1-1.el9 docker-ce-cli-29.6.1-1.el9 containerd.io-2.2.5-1.el9 \
  docker-buildx-plugin-0.35.0-1.el9 docker-compose-plugin-5.3.1-1.el9 docker-ce-rootless-extras-29.6.1-1.el9
sudo systemctl enable --now docker.service
rpm -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
test ! -e /etc/docker/daemon.json
docker info --format '{{.Driver}} | {{json .DriverStatus}}'
```

- **Exact versions:** if a package name with an exact version is not found, list the published builds with `dnf list --showduplicates docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin` and pick the build for the node's architecture with the same version and release. Record the `rpm -q` output.
- **`docker-ce-rootless-extras`:** `docker-ce` pulls it in as a weak dependency. Without a version, the repository picks its latest build (29.9.2 in R4), so the command above pins it to the engine version. Rootless mode is not used.
- **Image store check:** the `docker info` line must show `overlayfs` with `driver-type io.containerd.snapshotter.v1`, the same as production. Do not continue if it does not. Images built there then have OCI index digests as local IDs, and the archive audits accept them (#52).
- After Docker, follow the Docker preservation steps in "Layout and installation" as written.
- **Docker installed after k3s breaks Pod networking.** In R4 Docker was installed on a VM where k3s and Cilium were already running. Afterwards `iptables-save` had no `CILIUM_FORWARD`/`CILIUM_INPUT`/`CILIUM_OUTPUT` chains, and Pods lost gateway and DNS access, while `cilium status` still reported Ready. Whether the Docker installation triggered a firewalld reload was not determined, and the order in which Docker and k3s were installed on the production node is not recorded. Install Docker first. If k3s is already there, check the dataplane after installing Docker, not just agent health:

  ```sh
  sudo iptables-save | grep -c '^:CILIUM_FORWARD'    # must be 1
  # plus a one-off Pod: DNS lookup and HTTPS to https://get.k3s.io
  ```

  If the chains are missing, restore them with the Cilium rollout restart in "Backups and recovery" (the firewalld reload recovery), then repeat the Pod check. In R4 this restored the chains and the same Pod request returned 200.

**Minimal-OS details** measured in R4 (2026-10-25, Oracle Linux 9.7 minimal). Whether the production node needed the same steps is not recorded:

- **`tar` is missing** from the minimal install. The k3s installer and the Cilium CLI archive need it: `sudo dnf install -y tar`.
- **k3s binary:** download it from the official release, verify the release checksum and install it as `/usr/local/bin/k3s` mode 0755. Copy `config.yaml` to `/etc/rancher/k3s/config.yaml` mode 0600.
- **Installer:** run it with `INSTALL_K3S_SKIP_DOWNLOAD=binary`, not `=true`. `true` also skips the SELinux RPMs. `binary` skips only the binary, and the installer installs `k3s-selinux` (1.6-1.el9 in R4) and `container-selinux` from the official Rancher repository. The Cilium CLI archive is `cilium-linux-arm64.tar.gz` on aarch64 (`cilium-linux-amd64.tar.gz` on x86_64):

  ```sh
  sudo env INSTALL_K3S_SKIP_DOWNLOAD=binary INSTALL_K3S_VERSION='v1.36.4+k3s1' sh ./install-k3s.sh server
  sudo tar -xzf cilium-linux-arm64.tar.gz -C /usr/local/bin cilium
  sudo env KUBECONFIG=/etc/rancher/k3s/k3s.yaml /usr/local/bin/cilium install --version 1.20.2 --values cilium-values.yaml
  ```

- **Checks:** SELinux stays enforcing, the Cilium ConfigMap shows `kube-proxy-replacement: "false"`, and Cilium and the node are Ready.

**Network contract:** issue #13 default allow plus the #62 m2-hosting ingress CNPs that `infra/hosting/render.sh` emits.

- Steps 0/1 of [DEFAULT-ALLOW.md](DEFAULT-ALLOW.md) do not apply on a new node: the old ipsets, sync units and CCNPs never existed, because `render-policy.sh` emits an empty List. Record their absence with `kubectl get ccnp --ignore-not-found`.
- Pod CIDR → TCP 6443 rule (DEFAULT-ALLOW.md step 3, standalone; do not run that document's steps on a new node). Add it to the runtime and permanent configurations separately. **No reload:**

  ```sh
  cidr_rule='rule family="ipv4" source address="10.42.0.0/16" port port="6443" protocol="tcp" accept'
  sudo firewall-cmd --zone=public --query-rich-rule="$cidr_rule" || sudo firewall-cmd --zone=public --add-rich-rule="$cidr_rule"
  sudo firewall-cmd --permanent --zone=public --query-rich-rule="$cidr_rule" || sudo firewall-cmd --permanent --zone=public --add-rich-rule="$cidr_rule"
  ```

- Then apply the hosting procedure in `infra/hosting/README.md` (render, server dry-run, images imported with `k3s ctr images import`, web/API rollout), with images built from the same source with the production arguments for the node's platform.
- Checks:
  - `kubectl -n m2-hosting get cnp hosting-boundary hosting-access-web-link-v1 --ignore-not-found -o name` prints nothing, and `kubectl -n m2-hosting get cnp -o name` lists exactly `hosting-api-ingress`, `hosting-web-ingress` and `hosting-postgres-ingress`.
  - `iptables-save` shows `CILIUM_FORWARD` and `CILIUM_POST_nat`, and `cilium status` is OK.
  - Pod DNS/HTTPS works.
  - "Site checks" below.

## Cilium DNS proxy (#60)

`cilium-values.yaml` sets `l7Proxy: true` (user decision (a) on #60), the same as production. `toFQDNs` rules, such as the codex-broker's explicit `fqdn` switch for `auth.openai.com` and `chatgpt.com`, need the DNS proxy: it reads the DNS answers of endpoints with `rules.dns` and allows the learned IPs. With `l7Proxy: false` those rules are not enforced. The proxy runs inside cilium-agent. `envoy.enabled: false` keeps the cilium-envoy DaemonSet absent; no HTTP/Kafka L7 rules are used. L3/L4 policy meaning, kube-proxy and `allow-localhost: policy` do not change. For an endpoint whose policy has `rules.dns`, **all** of its DNS goes through the proxy, cluster-internal names included (`kubernetes.default.svc`, Service names). If the proxy path fails, that endpoint cannot resolve anything, including the Kubernetes API name. Endpoints without `rules.dns` are not proxied.

**Production already runs this.** A read-only check on 2026-10-26 found `enable-l7-proxy: "true"`, `external-envoy-proxy: "false"`, `enable-hubble: "false"` and no cilium-envoy DaemonSet. The repository file said `false` from #1 until #60, which was a drift from the live value. Production needs no upgrade or agent restart: before applying FQDN policies there, check those values only, using the `get cm` line below.

The development VM (deleted in #125) was installed from the old file and was switched with the procedure below on 2026-10-26. Its FQDN result is in "Development VM result" below; the follow-up is #70. The procedure also applies to any cluster installed from a file older than #60. Run it in a maintenance window with no runner turns in progress:

1. Save the config, upgrade, and diff. **This block ends at the diff on purpose:**

```sh
k() { sudo /usr/local/bin/k3s kubectl "$@"; }
cm() { k -n kube-system get cm cilium-config -o json | python3 -c 'import json,sys; print(json.dumps(json.load(sys.stdin)["data"],sort_keys=True,indent=0))'; }
cm > /tmp/cilium-config-before.json
sudo env KUBECONFIG=/etc/rancher/k3s/k3s.yaml /usr/local/bin/cilium upgrade --version 1.20.2 --values cilium-values.yaml
cm > /tmp/cilium-config-after.json
diff /tmp/cilium-config-before.json /tmp/cilium-config-after.json
```

2. **Read the diff before going on.**
   - `diff` exits 1 for the intended change too, so its exit code decides nothing.
   - Continue only if the upgrade succeeded and every changed, added or removed line is an intended key.
   - Otherwise do not restart. Run the upgrade again with the previous values file (the committed version before your change), check that the diff against `cilium-config-before.json` is empty, and stop. The running agent still has the old configuration until a restart.

3. Only then restart the agent and the operator (the chart rolls neither on a ConfigMap change), and check:

```sh
k() { sudo /usr/local/bin/k3s kubectl "$@"; }
k -n kube-system rollout restart ds/cilium deploy/cilium-operator
k -n kube-system rollout status ds/cilium --timeout=300s; k -n kube-system rollout status deploy/cilium-operator --timeout=300s
k -n kube-system exec ds/cilium -c cilium-agent -- cilium-dbg status | grep -E '^(Cilium|KubeProxyReplacement|Proxy Status|Hubble):'   # Proxy Status OK, Envoy: embedded
k -n kube-system get cm cilium-config -o jsonpath='{.data.enable-l7-proxy} {.data.external-envoy-proxy} {.data.kube-proxy-replacement}{"\n"}'   # true false false
k -n kube-system get ds cilium-envoy    # NotFound
```

- **Keep `kubeProxyReplacement: false` pinned.** `cilium-values.yaml` sets it, and the upgrade above uses that file, not `--reuse-values`.
  - The CLI still prints "Auto-detected kube-proxy has not been installed / Cilium will fully replace all functionalities of kube-proxy", because k3s embeds kube-proxy and has no DaemonSet to detect. The pinned file value wins.
  - On the development VM the Helm release values had held `kubeProxyReplacement: true` while the live ConfigMap said `false`. A `--reuse-values --set <one key>` upgrade re-rendered `true` and changed a second key (#60, 2026-10-27). That shows the drift between the stored values and the live config on that VM; it does not show that every `--reuse-values` upgrade flips KPR.
  - With `--reuse-values`, always add `--set kubeProxyReplacement=false` and still diff.
- **Restart the operator too.** On the development VM an operator left running from before the DNS-proxy switch kept marking CiliumNetworkPolicies `Valid=False` until it was restarted (#60). Production's operator started in the same rollout that enabled `l7-proxy` (2026-09-25) and its CNPs are all Valid.
- `cilium upgrade` only updates the ConfigMap. The agent reads `enable-l7-proxy` at start, so the explicit `rollout restart` replaces the agent Pod once (single node; 13 s on the development VM, 2026-10-26). Established connections keep working in the BPF datapath, but new endpoints and policy changes wait until the agent is Ready.
- Then check the dataplane, not only agent health: `cilium status` OK, `iptables-save | grep -c '^:CILIUM_FORWARD'` is 1, Pod DNS works, and Traefik and the API still answer.
- **Acceptance (one endpoint, one policy set, both outcomes):**
  - Record every policy that selects the endpoint.
  - Both allowed names (`auth.openai.com`, `chatgpt.com`) connect.
  - A non-allowed name and a direct IP are each recorded together with the DNS answer, the destination IP and the policy drop (`cilium-dbg monitor --type drop` in the agent).
  - `toFQDNs` allows the IPs learned from the allowed names' DNS answers, so the direct-IP sample must not be one of those IPs.
  - A timeout alone is inconclusive.
- **Cost:** record cilium-agent memory and CPU before and after, measured the same way. A rollout can replace the agent Pod instead of restarting its container, so record:
  - the Pod UID, creation time and container restart counts before and after;
  - the number of rollouts.

  This separates the expected replacement from an unexpected restart.
- **Hubble** stays disabled. If a verification window uses it, enable only the agent part for that window: `cilium hubble enable --relay=false --ui=false`. The plain command enables relay by default. Afterwards:
  - `cilium hubble disable`;
  - check that `cilium-config` `enable-hubble` is `false` or absent and that no `hubble-relay` or `hubble-ui` Deployment exists;
  - record the temporary difference.
- **Rollback:** set `l7Proxy: false` and run the same `cilium upgrade` with the diff and both restarts. FQDN egress (`toFQDNs`) then stops working. The broker's default `world` egress does not depend on the proxy.

### Development VM result: the DNS proxy path failed (#60, follow-up #70)

The broker's FQDN egress was measured on the development VM (deleted in #125) with Cilium 1.20.2. That VM matched production in KPR `false`, tunnel (vxlan), iptables masquerade and host legacy routing.
- **Symptom:** with the broker's `fqdn` policy, **every** lookup from the broker times out over UDP and TCP to CoreDNS (`10.43.0.10`), cluster names included. So TokenReview and Pod GET fail too.
- **What was observed:**
  - The proxy receives and forwards the queries (received = forwarded, denied 0).
  - Host-to-CoreDNS queries work.
  - Neither Cilium nor nftables shows a drop.
  - Host conntrack shows the proxy's upstream query `[UNREPLIED]`.
  - Firewalld is not confirmed as the cause.
- **It depends on the policy path:** deleting only the broker CNP made all lookups and the API work at once. Restoring the identical CNP brought the failure back.
- **Tried without effect:**
  - **The stale operator:** restarting it made the CNPs `Valid=True` but did not fix DNS.
  - **Candidate 1, `dnsProxy.enableTransparentMode=false`:** applied as a single-key change, then restored. It changed nothing observable: all 6 lookups timed out at baseline, while applied and after restore. This does not rule transparent mode out of a combined cause.
- **Decision (user, 2026-10-29):**
  - The broker defaults to `egress: world`, which has no `rules.dns` and so no proxy path. `fqdn` stays an explicit switch.
  - Candidate 2 (`bpf.tproxy=true`) and restoring the domain restriction are **[#70](https://github.com/Pseudo-Lab/Anxious-Lookout-Season-13/issues/70)**: its plan, gates and restore (`--set bpf.tproxy=null`, not `false`) are recorded there.
  - Production has the same values, so the same failure is likely there for any `rules.dns` endpoint until #70 resolves it; a development result alone does not prove it. Changing production values is a separate user decision.

## Validation and reboot

Follow `DEFAULT-ALLOW.md` for the removed objects and both firewall views, then run "Site checks" below, with the PAT checks in `backend/AGENT-RESEARCH.md` "Operating the PAT API" (no real credential: missing or fake `rpat1.` → 401, `llm.md` → 200; on a plain-HTTP origin the flag stays off and the agent route is 404). Run the Docker regressions. An API response alone is not the end-to-end gate. The runner TCP8080/login/Codex response/logout check and the API Pod's `/run/runner-kube` request to the Kubernetes API are retired with the runner (#124): the current API Pod mounts no ServiceAccount token. The historical issue-1 tenant matrix is no longer an acceptance requirement for default-allow namespaces.

### Site checks

After a rollout, on a new node and after the transition above:

- From the API Pod, `/readyz` returns 200.
- Through Traefik with the site's Host: the web root and `/api/version` return 200, and `/api/internal/research/tools` returns 404.
- With a signed-in approved editor session: a research read, a create, a CAS PATCH with `Origin` and `expectedVersion` (a stale version is 409), and a readback of the body and version number.
- PAT path: follow `backend/AGENT-RESEARCH.md` "Operating the PAT API". On a plain-HTTP origin `RESEARCH_AGENT_API_ENABLE` stays false (the API refuses it without HTTPS 443) and `POST /api/research/agent/v1/research_list` returns 404. PAT issue and use are checked only on an HTTPS origin.

Use [REBOOT.md](REBOOT.md) for reboot evidence. The collector checks current infrastructure and policy presence, then exits 2 to require live API follow-up; it does not assert that policy contents or the application path passed.

## Backups and recovery

`backup.sh /var/backups/anxious-lookout/k3s` uses SQLite's online backup API without stopping k3s or Docker. It includes matching token, credential/TLS material, config, host configuration, and CCNP/CNP/KNP exports. Avoid concurrent credential rotation. Archives are root-only, credential-bearing, and exclude application/PVC data. Keep seven verified snapshots and an encrypted off-host copy before manual pruning. A local archive does not protect against host loss.

Run `validation/restore-check.py` in a disposable `python:3.12-alpine` container with `--network none --read-only --tmpfs /tmp`, mounting only the archive at `/backup.tar.gz:ro` and checker read-only. It verifies SQLite integrity, nonempty Kine and recovery inputs, without requiring the retired guards. It does not validate policy semantics. `restore-check.sh` additionally boots an isolated copied datastore API and compares the serving Secret hash; it inventories restored policies/namespaces. Compare that inventory with the backup's intended baseline separately. Never mount or restore over the live datastore for a test. Full recovery also requires version pins, token, application data and live network checks.

On this host a firewalld reload removed Cilium-managed iptables chains despite healthy Cilium status. The transition uses explicit runtime and permanent changes, **no reload**. If a separately authorized reload breaks forwarding, the operator can restore the dataplane with:

```bash
sudo /usr/local/bin/k3s kubectl -n kube-system rollout restart daemonset/cilium
sudo /usr/local/bin/k3s kubectl -n kube-system rollout status daemonset/cilium --timeout=180s
sudo env KUBECONFIG=/etc/rancher/k3s/k3s.yaml /usr/local/bin/cilium status --wait
```

Expect a network interruption. Check `CILIUM_FORWARD` and `CILIUM_POST_nat`, DNS/HTTPS, the m2-hosting ingress CNPs, API access and Docker regressions afterwards; agent health alone is insufficient. Keep independent recovery access. Do not uninstall Cilium/k3s or remove Docker as part of this change.
