variable "kubeconfig" {
  description = "Kubeconfig of the target cluster."
  type        = string
  sensitive   = true
}

variable "vault_addr" {
  description = "Vault address used by the ClusterSecretStore."
  type        = string
}

variable "vault_auth_path" {
  description = "Vault kubernetes auth mount path."
  type        = string
  default     = "kubernetes"
}

variable "vault_role" {
  description = "Vault kubernetes auth role for External Secrets."
  type        = string
  default     = "external-secrets"
}

variable "vault_kv_mount" {
  description = "Vault KV v2 mount read by the store."
  type        = string
  default     = "secret"
}

variable "install_external_secrets" {
  description = "Install External Secrets Operator and the vault-backend ClusterSecretStore."
  type        = bool
  default     = true
}

variable "ingress_service_type" {
  description = "Service type of the ingress-nginx controller (LoadBalancer on clouds, NodePort on kind)."
  type        = string
  default     = "LoadBalancer"

  validation {
    condition     = contains(["LoadBalancer", "NodePort", "ClusterIP"], var.ingress_service_type)
    error_message = "ingress_service_type must be LoadBalancer, NodePort or ClusterIP."
  }
}

variable "ingress_nginx_chart_version" {
  type    = string
  default = "4.11.8"
}

variable "cert_manager_chart_version" {
  type    = string
  default = "v1.16.2"
}

variable "external_secrets_chart_version" {
  type    = string
  default = "0.10.7"
}
