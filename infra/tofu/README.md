# infra/tofu

OpenTofu (>= 1.10) code for the Magnet platform's infrastructure.

- `modules/`: building blocks (`network`, `cluster`, `postgres`, `dns-tls`). Each has its own README.
- `providers/`: one root-style module per target (`aws`, `gcp`, `hetzner`, `none` for bring-your-own clusters). A provider composes the modules and satisfies the output contract below.
- `envs/`: deployable environments (`dev`, `staging`, `prod`) that call a provider, with an S3 backend (`backend.hcl`, see `backend.hcl.example`) and state and plan encryption.
- `bootstrap/`: run once to create the state bucket, KMS keys, GitHub OIDC provider and CI roles.
- `smoke/`: kind smoke root used by CI (`providers/none` with CloudNativePG, dev-mode Vault and External Secrets, local state).

## Provider selection

`aws` (RDS + EKS) is the default for staging and prod because it supports GitHub OIDC. `gcp` and `hetzner` stay selectable providers. `hetzner` must not be used by CI workflows (plan/apply) until it supports short-lived credentials, because Hetzner Cloud only issues long-lived API tokens.

## Output contract

Every provider and every env must export these outputs. `node infra/tofu/scripts/check-contract.mjs` (`pnpm --filter @magnet/infra tofu:check`) enforces it.

| Output              | Meaning                                      |
| ------------------- | -------------------------------------------- |
| `pg_dsn_secret_ref` | Vault KV reference of the admin Postgres DSN |
| `kubeconfig`        | Kubeconfig of the cluster (sensitive)        |
| `ingress_hostname`  | Public hostname served by the ingress        |
| `vault_addr`        | In-cluster Vault address for the store       |

Secrets never appear in outputs: the admin DSN is written straight to Vault at `magnet/postgres/admin` (keys `username`, `password`, `host`, `port`, `dsn`) and only its reference is exported. Roles and databases are created by the chart's db-bootstrap hook, not by OpenTofu.

## Vault access in CI

`providers/aws` declares `provider "vault"` with its token taken from `VAULT_TOKEN`. CI obtains it with `hashicorp/vault-action` (JWT/OIDC, audience `vault`, `exportToken`), using repository (or organization) variables, not environment-scoped ones, because the `preflight` job in `deploy.yml` runs outside the GitHub environments: `VAULT_ADDR_STAGING`, `VAULT_JWT_ROLE_STAGING_PLAN` (read-only plan role), `VAULT_JWT_ROLE_STAGING`, `VAULT_ADDR_PROD` and `VAULT_JWT_ROLE_PROD`. Vault-side prerequisite: a `jwt` auth backend at `auth/jwt` bound to `https://token.actions.githubusercontent.com`, with roles bound to the subject `repo:SCD-24/magnet:environment:<env>` (apply) and `repo:SCD-24/magnet:pull_request` (plan).

## Checks

CI (`.github/workflows/infra.yml`, job `tofu-static`) runs `tofu fmt -check -recursive`, `tofu init -backend=false && tofu validate` in every module, provider, env, `smoke/` and `bootstrap/`, TFLint with `.tflint.hcl`, and the contract check.
