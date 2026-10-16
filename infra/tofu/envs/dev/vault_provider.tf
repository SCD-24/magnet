variable "vault_provider_addr" {
  description = "Vault address reachable from where tofu runs (e.g. port-forward); empty = vault_addr. Auth via VAULT_TOKEN."
  type        = string
  default     = ""
}
