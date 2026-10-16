output "pg_dsn_secret_ref" {
  value = module.env.pg_dsn_secret_ref
}

output "kubeconfig" {
  value     = module.env.kubeconfig
  sensitive = true
}

output "ingress_hostname" {
  value = module.env.ingress_hostname
}

output "vault_addr" {
  value = module.env.vault_addr
}
