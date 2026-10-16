# providers/aws

VPC + EKS (pinned terraform-aws-modules) + RDS PostgreSQL 16 + Route53 record. The admin password is a
`random_password` written straight to Vault KV. Vault is external (`vault_addr`: in-cluster address for the
ClusterSecretStore and the contract output).

- `vault_provider_addr` (default = `vault_addr`) is the address the vault provider uses from where tofu
  runs; authenticate with the `VAULT_TOKEN` environment variable.
- `plan_role_arn` (optional): CI plan role granted EKS read access (AmazonEKSAdminViewPolicy, cluster scope;
  Helm release state lives in Secrets, which the plain View policy cannot read). Plan also needs
  a read-capable `VAULT_TOKEN`.
- `skip_final_snapshot` (default false): the RDS final snapshot id is `<name>-final-<8 hex>` (random suffix, see `random_id.snapshot`).
