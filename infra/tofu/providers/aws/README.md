# providers/aws

VPC + EKS (pinned terraform-aws-modules) + RDS PostgreSQL 18 + Route53 record. The admin password is a
`random_password` written straight to Vault KV. Vault is external (`vault_addr`: in-cluster address for the
ClusterSecretStore and the contract output).

- `vault_provider_addr` (default = `vault_addr`) is the address the vault provider uses from where tofu
  runs; authenticate with the `VAULT_TOKEN` environment variable.
- `plan_role_arn` (optional): CI plan role granted EKS read access (AmazonEKSAdminViewPolicy, cluster scope;
  Helm release state lives in Secrets, which the plain View policy cannot read). Plan also needs
  a read-capable `VAULT_TOKEN`.
- `engine_version = "18"` takes the RDS default 18.x minor; RDS for PostgreSQL 18.6 ships pgvector 0.8.2
  (the CNPG and local images ship 0.8.7). `allow_major_version_upgrade = true` with `apply_immediately` left
  false, so a major upgrade of an existing instance runs in the next maintenance window.
- `skip_final_snapshot` (default false): the RDS final snapshot id is `<name>-final-<8 hex>` (random suffix, see `random_id.snapshot`).
