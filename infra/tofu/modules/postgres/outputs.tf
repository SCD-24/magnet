output "pg_dsn_secret_ref" {
  description = "Vault KV reference holding the admin DSN (never the DSN itself)."
  value       = local.secret_ref
}
