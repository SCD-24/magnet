# providers/hetzner

hcloud network + k3s on an `hcloud_server` (cloud-init) + in-cluster Postgres (`cloudnativepg`).
The kubeconfig is fetched over SSH by `scripts/fetch-kubeconfig.sh` (needs bash, ssh, jq).
Hetzner credentials come from `HCLOUD_TOKEN` in the environment. Vault is external (`vault_addr`).

`aws` (RDS + EKS) is the default for staging and prod because it supports GitHub OIDC; `gcp` and `hetzner` stay selectable. Do not use `hetzner` from CI workflows (plan/apply) until it supports short-lived credentials: Hetzner Cloud only issues long-lived API tokens.
