variable "vault_provider_addr" {
  description = "Vault address reachable from where tofu runs (port-forward/ingress); used only by the vault provider. Empty = vault_addr. Auth via VAULT_TOKEN."
  type        = string
  default     = ""
}

variable "ingress_service_type" {
  description = "Service type of the Traefik ingress controller (NodePort suits kind)."
  type        = string
  default     = "NodePort"
}
