# providers/none

Bring-your-own-cluster provider (kind, k3d, existing). Needs no cloud credentials.
Toggles: `postgres_mode`, `install_vault` (`vault_dev` for dev mode), `install_external_secrets`.
Satisfies the contract outputs `pg_dsn_secret_ref`, `kubeconfig`, `ingress_hostname`, `vault_addr`.

- `kubeconfig` output: the `kubeconfig` variable, else the contents of `kubeconfig_path`.
- `vault_addr` is the in-cluster address used by the ClusterSecretStore and the contract output.
  `vault_provider_addr` (default = `vault_addr`) is what the vault provider talks to; it must be
  reachable from where tofu runs (e.g. `kubectl port-forward -n vault svc/vault 8200` ->
  `http://127.0.0.1:8200`). Authenticate by exporting `VAULT_TOKEN` (dev-mode root token: `root`).
- With `install_vault` + `vault_dev` the Vault kubernetes auth backend, a `secret/data/magnet/*`
  read policy and the `external-secrets` role are configured so the ClusterSecretStore is Ready.
- `install_vault=true`, `vault_dev=false`, `postgres_mode=cloudnativepg` is rejected (init/unseal is out of scope).
- First apply is two-phase (the vault provider needs a reachable Vault): run
  `tofu apply -target=module.smoke.helm_release.vault` (from `smoke/`; use
  `module.env.helm_release.vault` from `envs/dev`, `helm_release.vault` when applying
  `providers/none` directly), then
  `kubectl port-forward -n vault svc/vault 8200:8200 &`, then a full `tofu apply`.
- `ingress_service_type` defaults to `NodePort` (kind).
