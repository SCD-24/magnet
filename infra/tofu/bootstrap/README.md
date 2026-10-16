# bootstrap

Run once with local state, then migrate to the S3 backend. Creates the state bucket, per-env KMS keys,
the GitHub OIDC provider and per-env CI roles.

## Roles

- `magnet-<env>-plan`: trusted for the `repo:<repo>:pull_request` subject; read-only plus state locking.
  To plan `providers/aws`, set `plan_role_arn` (bootstrap output `plan_role_arns[<env>]`) in
  `envs/<env>/terraform.tfvars` so the role gets EKS read access (AmazonEKSAdminViewPolicy, since
  Helm release state lives in Secrets). Planning the vault resources also needs a read-capable `VAULT_TOKEN`
  (read-only policy) supplied to the plan job.
- `magnet-<env>-apply`: AdministratorAccess, trusted **only** for the
  `repo:<repo>:environment:<env>` subject.

## Prerequisite: GitHub environments

Because the apply role trusts only the environment subject, each GitHub environment (`staging`, `prod`)
must be configured to:

1. restrict deployment branches to `main`, and
2. require reviewers.

Without both, anyone able to run a workflow targeting the environment can assume an administrator role.
