# Infrastructure as code

GitHub Actions runs the workflows described below. `deploy.yml` is turned off. Merges still need
the local gate (see [merge gate](conventions/merge-gate.md)).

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

- `tofu-static`: fmt, validate, tflint and the contract check.
- `tofu-plan-staging`: a sticky plan comment on same-repo pull requests when the plan variables are set,
  a job summary on forks.
- `helm`: lint, template, kubeconform and the rendered-secret scan via `deploy/ci/render-chart.sh`.
- `smoke-kind`: builds every image, installs the chart on kind against CloudNativePG, dev Vault and
  External Secrets, checks migrations, readiness and health endpoints, then uninstalls.

The `Deploy manifest drift` step in `.github/workflows/ci.yml` fails when generated files are stale.

`.github/workflows/deploy.yml` runs on `main` only. It pushes images to ghcr by digest and applies
staging, then production, when configured, behind environment approval.

## Pinned versions to change together

Tests do not check these pairs, so change both sides in one pull request.

- Temporal: `ARG TEMPORAL_VERSION` in `deploy/docker/temporal-server.Dockerfile` must match the Helm subchart's `server.image.tag`. Each base image tag is pinned with a digest and changes together with it.
- tls-init: the base image tag in `infra/tls-init/Dockerfile` must match `TLS_INIT_IMAGE` in `scripts/gen-deploy.mjs`.
- Node in the agent image: `NODE_MAJOR` in `deploy/docker/agent-vm.Dockerfile` follows the current Node LTS line. A new major goes LTS each October, so check it then.
- NodeSource key: the build checks the key's fingerprint against `NODESOURCE_KEY_FPR` in `deploy/docker/agent-vm.Dockerfile`. When NodeSource rotates its signing key, update the fingerprint from the key at `https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key`.
