# providers/hetzner

hcloud network + k3s on an `hcloud_server` (cloud-init) + in-cluster Postgres (`cloudnativepg`).
The kubeconfig is fetched over SSH by `scripts/fetch-kubeconfig.sh` (needs bash, ssh, jq).
Hetzner credentials come from `HCLOUD_TOKEN` in the environment. Vault is external (`vault_addr`).

`aws` (RDS + EKS) is the default for staging and prod because it supports GitHub OIDC; `gcp` and `hetzner` stay selectable. Do not use `hetzner` from CI workflows (plan/apply) until it supports short-lived credentials: Hetzner Cloud only issues long-lived API tokens.

NetworkPolicy enforcement (#961): k3s ships an embedded network policy controller (kube-router) that is on by
default, so the chart's NetworkPolicies (Keycloak, Temporal) are enforced as long as the k3s flags do not turn
it off. `infra/cloud-pins.test.ts` fails if `--disable-network-policy` or `--flannel-backend=none` is added to the
install line without a replacement CNI being reviewed. Not verified: no live k3s check that the policy blocks a pod.
