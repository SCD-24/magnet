# postgres

Modes: `cloudnativepg` (pinned CNPG chart + a local `cnpg-cluster` chart that renders the Cluster CR on a
pinned PG16 standard image, which includes pgvector; admin DSN written to Vault KV v2) or `external`
(passes through `dsn_secret_ref`, which must be non-empty).
The admin Vault entry (`<vault_kv_mount>/<vault_kv_path>`, default `secret/magnet/postgres/admin`) holds
keys `dsn`, `username`, `password`, `host` and `port`; the Helm db-bootstrap hook reads
`username`/`password` (and `host`/`port` when `dbBootstrap.host` is empty).
Outputs only `pg_dsn_secret_ref`. Roles/databases are not created by OpenTofu.
