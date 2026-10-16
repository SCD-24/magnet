output "pg_dsn_secret_ref" {
  description = "Vault KV reference of the admin DSN."
  value       = module.postgres.pg_dsn_secret_ref
}

output "kubeconfig" {
  description = "Kubeconfig of the GKE cluster."
  value       = module.cluster.kubeconfig
  sensitive   = true
}

output "ingress_hostname" {
  description = "Ingress hostname."
  value       = module.dns_tls.ingress_hostname
}

output "vault_addr" {
  description = "Vault address."
  value       = var.vault_addr
}
