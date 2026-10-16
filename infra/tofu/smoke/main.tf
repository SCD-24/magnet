# Smoke root for a local kind cluster: no cloud credentials, dev-mode Vault.
# Requires VAULT_TOKEN (dev root token) and a port-forward to Vault at vault_provider_addr.
# First apply is two-phase: `tofu apply -target=module.smoke.helm_release.vault`, then
# `kubectl port-forward -n vault svc/vault 8200:8200 &`, then `tofu apply`.
module "smoke" {
  source = "../providers/none"

  kubeconfig_path          = var.kubeconfig_path
  ingress_hostname         = var.ingress_hostname
  vault_addr               = var.vault_addr
  vault_provider_addr      = var.vault_provider_addr
  ingress_service_type     = "NodePort"
  postgres_mode            = "cloudnativepg"
  install_vault            = true
  vault_dev                = true
  install_external_secrets = true
}
