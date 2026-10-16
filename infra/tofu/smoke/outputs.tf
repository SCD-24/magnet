output "ingress_hostname" {
  value = module.smoke.ingress_hostname
}

output "pg_dsn_secret_ref" {
  value = module.smoke.pg_dsn_secret_ref
}
