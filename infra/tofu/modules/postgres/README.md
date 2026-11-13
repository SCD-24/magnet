# postgres

Modes: `cloudnativepg` (pinned CNPG chart + a local `cnpg-cluster` chart that renders the Cluster CR on a
pinned PG18 standard image, which includes pgvector 0.8.7; admin DSN written to Vault KV v2) or `external`
(passes through `dsn_secret_ref`, which must be non-empty).
The admin Vault entry (`<vault_kv_mount>/<vault_kv_path>`, default `secret/magnet/postgres/admin`) holds
keys `dsn`, `username`, `password`, `host` and `port`; the Helm db-bootstrap hook reads
`username`/`password` (and `host`/`port` when `dbBootstrap.host` is empty).
Outputs only `pg_dsn_secret_ref`. Roles/databases are not created by OpenTofu.

New clusters start on PostgreSQL 18.

The next `tofu apply` takes an existing PG16 cluster fully down, primary and replicas, for the in-place
`pg_upgrade`. Applying the PG18 `pg_image` makes the CNPG operator (chart 0.29.1, operator 1.30.1) run an
offline major upgrade: every pod stops until the upgrade job finishes, and replicas are re-cloned afterwards.
Take a backup first (pre-upgrade backups and WAL cannot be used for PITR on 18) and run `ANALYZE` afterwards. If the
job fails, set `pg_image` back to the PG16 image and the operator restarts the cluster on 16. Both images
must use the same Debian release (`bookworm`). For a blue/green upgrade instead, create a new cluster that
imports from the old one (CNPG `bootstrap.initdb.import`).
