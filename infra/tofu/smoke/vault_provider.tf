variable "vault_provider_addr" {
  description = "Vault address reachable from where tofu runs (e.g. port-forward); empty = vault_addr. Auth via VAULT_TOKEN."
  type        = string
  default     = "http://127.0.0.1:8200"
}
