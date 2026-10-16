# providers/gcp

VPC + GKE + Cloud SQL PostgreSQL 16 + Cloud DNS record. The admin password is a `random_password`
written straight to Vault KV. Vault is external (`vault_addr`).
