module "env" {
  source = "../../providers/none"

  kubeconfig_path          = var.kubeconfig_path
  ingress_hostname         = var.ingress_hostname
  vault_addr               = var.vault_addr
  vault_provider_addr      = var.vault_provider_addr
  ingress_service_type     = "NodePort"
  pg_dsn_secret_ref        = var.pg_dsn_secret_ref
  postgres_mode            = var.postgres_mode
  install_vault            = var.install_vault
  vault_dev                = var.vault_dev
  install_external_secrets = var.install_external_secrets
}
