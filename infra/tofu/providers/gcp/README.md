# providers/gcp

VPC + GKE + Cloud SQL PostgreSQL 18 + Cloud DNS record. The admin password is a `random_password`
written straight to Vault KV. Vault is external (`vault_addr`). Cloud SQL for PostgreSQL 18 supports
pgvector 0.8.5 (the CNPG and local images ship 0.8.7).
