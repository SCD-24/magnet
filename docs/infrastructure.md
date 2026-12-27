# Infrastructure as code

GitHub Actions runs the workflows described below. `deploy.yml` is disabled in the repository's Actions
settings, although the file still has a push trigger. Merges still need the local gate, with one
exception (see [merge gate](conventions/merge-gate.md#when-the-gate-cannot-run)).

## Layout

- `deploy/services.yaml` is the single source of truth for every deployable service.
- `scripts/gen-deploy.mjs` generates the Compose service file and the Helm `values.yaml` from it.
- `deploy/docker/` holds the Dockerfiles.
- `deploy/helm/magnet` holds the chart, with the overlays `values-saas.yaml`, `values-selfhost.yaml` and
  `ci/kind-values.yaml`.
- `deploy/ci/` holds the CI scripts.
- `infra/tofu` holds modules, providers and environments (see `infra/tofu/README.md`).

To add a service, see [Adding a service](development.md#adding-a-service). Commit the regenerated files.

Moving an existing cluster from ingress-nginx to Traefik: see [the migration note](infrastructure-ingress-migration.md).

## Output contract

Every provider and env exposes `pg_dsn_secret_ref`, `kubeconfig` (sensitive), `ingress_hostname` and
`vault_addr`. `infra/tofu/scripts/check-contract.mjs` enforces it.

## State, encryption and OIDC

- Environments use an S3 backend (`backend.hcl`, created by `infra/tofu/bootstrap`) with OpenTofu state
  and plan encryption.
- CI authenticates to AWS with GitHub OIDC only. Role ARNs and the state bucket are repository variables,
  never secrets.
- The plan role is trusted for pull requests. The apply role is trusted only for its GitHub environment,
  which must be restricted to `main` and require reviewers (see `infra/tofu/bootstrap/README.md`).

## Vault in CI

`providers/aws` reads its Vault token from `VAULT_TOKEN`, which CI obtains with `hashicorp/vault-action`
over GitHub OIDC.

Variables: `VAULT_ADDR_STAGING`, `VAULT_ADDR_PROD`, `VAULT_JWT_ROLE_STAGING`,
`VAULT_JWT_ROLE_STAGING_PLAN` (read-only, used by the PR plan) and `VAULT_JWT_ROLE_PROD`.

Vault must have a `jwt` auth backend at `auth/jwt` bound to `https://token.actions.githubusercontent.com`.
Its roles are bound to `repo:SCD-24/magnet:environment:<env>` (apply) and
`repo:SCD-24/magnet:pull_request` (plan). See `infra/tofu/README.md`.

## Deploy workflow variables

`.github/workflows/deploy.yml` runs a `preflight` job. It skips `apply-staging` / `apply-prod` with a
notice (no failure) when any required variable is empty. Image build and digest aggregation still run.

Required per environment:

- Staging: `AWS_APPLY_ROLE_ARN_STAGING`, `TOFU_STATE_BUCKET_STAGING`, `VAULT_ADDR_STAGING` and
  `VAULT_JWT_ROLE_STAGING`.
- Prod: `AWS_APPLY_ROLE_ARN_PROD`, `TOFU_STATE_BUCKET_PROD`, `VAULT_ADDR_PROD` and
  `VAULT_JWT_ROLE_PROD`.
- `AWS_REGION` is optional (default `eu-central-1`).

The preflight job runs outside the GitHub environments, so these must be repository (or organization)
variables. Production also requires staging to be configured, since it deploys after it.

## CI jobs

`.github/workflows/infra.yml` has these jobs:

- `changes`: the path filter. The other jobs run only when infrastructure paths changed, and always on
  nightly and manual runs, except `tofu-plan-staging`, which runs on pull requests only.
- `tofu-static`: fmt, validate, tflint and the contract check.
- `tofu-plan-staging`: a sticky plan comment on same-repo pull requests when the plan variables are set,
  a job summary on forks.
- `helm`: lint, template, kubeconform and the rendered-secret scan via `deploy/ci/render-chart.sh`.
  - kubeconform reads its schemas from `deploy/ci/schemas` only, never from the network. The files are unchanged
    copies: `kubernetes/` from `yannh/kubernetes-json-schema` at `d1c4696e4196b30341bd6831f1eaead0585ce936`, and
    `crds/` from `datreeio/CRDs-catalog` at `949aa8790a8382b195262b7b0655f7c91989fb62`.
  - A rendered kind without a schema fails the job with `could not find schema for <kind>`. Copy the missing file
    from the same commit, under the same path. To move to a newer commit, replace every file of that source and
    change the commit here.
  - `ClusterSPIFFEID` is the only kind that is not validated: neither source has a schema for it. It is named in
    `kubeconform_args` in the script.
- `agent-vm-image`: builds the agent VM container image and runs its tests (`scripts/agent-vm-test.sh`).
- `smoke-kind`: builds every image, installs the chart on kind against CloudNativePG, dev Vault and
  External Secrets, checks migrations, readiness, health endpoints and Temporal mTLS, then uninstalls.
  - The add-ons are applied in three steps: Vault, the CloudNativePG operator, then everything. Before the last
    step, `deploy/ci/wait-cnpg-webhook.sh` creates a `Cluster` as a server-side dry run until the API server
    reaches the operator's webhook. The operator's Helm release can be complete before that works. The wait is in
    this job only: `modules/postgres` has none, so a real install can still meet the same refusal.
  - `deploy/ci/check-temporal-tls.sh` accepts a Temporal client that exited up to 20 s after both the namespace Job
    completed and the public frontend was Ready. The Job uses the internal frontend, so it can finish while
    clients cannot connect yet. After that, a client that exits fails the job, and each client must run in the
    same container for at least 90 s.

The `Deploy manifest drift` step in `.github/workflows/ci.yml` fails when generated files are stale.

`.github/workflows/deploy.yml` is disabled in the Actions settings. When enabled it pushes images to ghcr
and applies staging, then production, when configured, behind environment approval. Only the two apply jobs
are limited to `main`: a manual run from another branch still pushes images.

## Notes that used to sit in `.tf` and `.hcl` files

Comments in OpenTofu and HCL files are not kept, so the reasons behind them live here.

- Bootstrap (`infra/tofu/bootstrap`): run once with local state, then migrate to the S3 backend. It creates the state bucket, per-env KMS keys and the GitHub OIDC trust. The plan role needs only the lock object, state read and KMS use. The apply role is gated by its trust policy (main branch or GitHub environment).
- Environments: `bucket`, `key` and `region` come from `tofu init -backend-config=backend.hcl`. `dev` takes the state passphrase from `TF_VAR_state_passphrase`. For `staging` and `prod`, set `plan_role_arn` in `terraform.tfvars` from the bootstrap output `plan_role_arns[<env>]`.
- Providers: every `provider "vault"` takes its token from `VAULT_TOKEN`. `providers/hetzner` fetches `/etc/rancher/k3s/k3s.yaml` over SSH and needs bash, ssh and jq on the runner. `providers/none` does not initialise or unseal a non-dev in-cluster Vault, and its Kubernetes auth setup is for a dev-mode Vault only. GCP gives Cloud SQL a private IP through private services access, and sets `edition = "ENTERPRISE"` because PostgreSQL 16+ defaults to Enterprise Plus, which has no custom tiers such as `db-custom-2-7680`. The AWS `tls` pin is a transitive requirement of `terraform-aws-modules/eks` 20.31.0. The AWS node group pins AL2023 because EKS ships no Amazon Linux 2 AMIs from Kubernetes 1.33 on.
- NetworkPolicy enforcement (#961) is explained in the README of `infra/tofu/providers/aws` and `infra/tofu/providers/gcp`.
- Traefik (`infra/tofu/modules/cluster`, #851) replaces the retired upstream ingress controller and serves the Ingress API through the `traefik` IngressClass. The service is `traefik/traefik`, and the provider modules read its load balancer address. `wait = true` is safe on kind because NodePort and ClusterIP services have no external address to wait for. Ingresses name the class explicitly (`ingress.className`). Traefik serves every router on port 80 in cleartext unless the entrypoint redirects, so all plain HTTP is redirected to HTTPS permanently (chart key `ports.web.http.redirections`; the schema rejects `ports.web.redirections`). The chart publishes Keycloak by allow-list (`/auth/realms/magnet`, `/auth/resources`; #930), which holds only if a Prefix path matches whole segments and an encoded slash cannot hide `..`. Traefik's default is plain string-prefix matching and `%2F` stays encoded unless refused, so `strictPrefixMatching` is on. `infra/helm-ingress-keycloak.test.ts` asserts both. `allowACMEByPass` keeps the cert-manager http01 solver (`/.well-known/acme-challenge` on port 80) out of the redirect, so the self-check and Let's Encrypt validation still succeed.
- The `ClusterSecretStore` and CloudNativePG `Cluster` are tiny local charts, not `kubernetes_manifest`, so planning works before the External Secrets and CNPG CRDs exist. The admin DSN goes straight to Vault and only its reference is output. Roles and databases are created by the app's migrations and bootstrap, not here.
- `infra/tofu/smoke`: a root for a local kind cluster with no cloud credentials and a dev-mode Vault. It needs `VAULT_TOKEN` (the dev root token) and a port-forward to Vault at `vault_provider_addr`. The first apply has two phases: `tofu apply -target=module.smoke.helm_release.vault`, then `kubectl port-forward -n vault svc/vault 8200:8200 &`, then `tofu apply`.
- `infra/tofu/.tflint.hcl`: cloud rulesets apply to `providers/` directories only. Enable the `aws` plugin (`github.com/terraform-linters/tflint-ruleset-aws`, version 0.38.0) where the plugin is installed.
- `infra/vault/config.hcl` is the dev-only Vault config for `docker-compose.yml`. It is not hardened and must never be used in production. File storage on the `vault-data` volume keeps secrets across `docker compose down` and `up` and host restarts, and only `down -v` wipes them. Vault runs as the non-root `vault` user, and `vault-volume-init` chowns `/vault/file`. The one listener (#819) serves TLS on 8210 with a cert from the dev CA (issued by tls-init, mounted at `/vault/tls`); there is no plain-HTTP listener. Vault 2.x answers 403 on `sys/generate-root` and `sys/rekey` for a caller without a token unless the endpoint is listed in `enable_unauthenticated_access`. `vault-init` makes its short-lived root token with `vault operator generate-root` (#1020) and has no token before that, so only `generate-root` is listed; `rekey` is not. The line is top level, because Vault 2.2.2 rejects it elsewhere. Leases are long so the dev root token that `vault-init` creates does not expire after the 32 day default.
- Vault policies (`infra/vault/policies/*.hcl`, copies in `deploy/helm/magnet/files/vault-policies/`; #819 and `docs/architecture/adr/0002-per-service-vault-tokens.md`): `infra/vault/init.sh` gives each policy to its service token. None has `sys/`, `auth/` or sudo.
  - `magnet-egress-proxy` is read only: no write, delete or list. `creds/*` covers both `user.*` and connection `conn.*` handles.
  - `magnet-model-gateway` is the write path for users' LLM keys, sign-in flows and user credentials, and has no list. Under `creds/` it holds only the two handle families it writes, because `conn.*` belongs to oauth-broker (#819 F1), so a model-gateway token cannot read, replace or delete OAuth tokens. The `user.<name>` handles are user secrets (`HANDLE_PREFIX` in `secrets.ts`), and web-search uses `CREDENTIAL_HANDLES` (`config.ts`). `delete` on the metadata paths lets `deleteUserSecret` remove a user secret and lets a host index with no route and no generation to keep be removed. `read` on metadata is for the presence check (`hasHandle`, `readPresence`) for `CREDENTIAL_HANDLES`.
  - `magnet-oauth-broker` writes and deletes connection credentials but never reads them: no read on `creds/`. It reads, writes and check-and-set writes OAuth refresh records (cas needs update only), and lists user ids and then each user's `oauth/` folder, which reveals user ids, not secrets.
  - `magnet-services` (`infra/vault/magnet-services.hcl`) is the policy of the Compose services token (model-gateway, oauth-broker, egress-proxy) that `init.sh` creates as `$VAULT_DEV_ROOT_TOKEN`. It is not root. Only users' secrets (KV v2 at `secret/`) are reachable (#787, #819).
  - `magnet-erasure-worker` (`infra/vault/erasure-worker.hcl`; #1430, `docs/architecture/account-erasure.md`, "Secrets inventory") is the identity of the account-erasure job that deletes every Vault key of one user. It is not wired yet: `init.sh` does not write it, the Helm chart does not ship it and no token carries it. Slice 3 adds the worker, its Kubernetes service account role and the wiring. It can list and destroy and nothing else: no `secret/data/` path, so it can neither read a credential nor plant one. `delete` on the metadata path removes every version of a key. The other three policies keep their narrow grants and gain nothing from it.

## Pinned versions to change together

Tests do not check these pairs, so change both sides in one pull request.

- Temporal: `ARG TEMPORAL_VERSION` in `deploy/docker/temporal-server.Dockerfile` must match the server version of the Temporal subchart (chart 1.9.0 is server 1.32.3, see `deploy/helm/magnet/README.md`). The chart's own image tag cannot show a mismatch: the overlays run the Magnet server image, tagged by build and not by Temporal version. A test does check that `TEMPORAL_VERSION` equals the server version in `infra/temporal-server/go.mod`. Each base image tag is pinned with a digest and changes together with it.
- tls-init: the base image tag in `infra/tls-init/Dockerfile` must match `TLS_INIT_IMAGE` in `scripts/gen-deploy.mjs`.
- Node in the agent image: `NODE_MAJOR` in `deploy/docker/agent-vm.Dockerfile` follows the current Node LTS line. A new major goes LTS each October, so check it then.
- NodeSource key: the build checks the key's fingerprint against `NODESOURCE_KEY_FPR` in `deploy/docker/agent-vm.Dockerfile`. When NodeSource rotates its signing key, update the fingerprint from the key at `https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key`.

The packages that `apk add` and `apt-get install` put into an image have no version pin, on purpose. Alpine and Debian drop a package version from their mirrors when they publish a fix, so a pin would break the build and hold the fix back. The package manager checks the signatures. Two builds of the same commit can therefore contain different package versions.
