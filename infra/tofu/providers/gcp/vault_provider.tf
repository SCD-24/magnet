variable "vault_provider_addr" {
  description = "Vault address reachable from where tofu runs; used only by the vault provider. Empty = vault_addr. Auth via VAULT_TOKEN."
  type        = string
  default     = ""
}

locals {
  vault_provider_addr = var.vault_provider_addr != "" ? var.vault_provider_addr : var.vault_addr
}
