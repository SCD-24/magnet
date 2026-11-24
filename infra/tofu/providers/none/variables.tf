variable "kubeconfig" {
  description = "Kubeconfig content of an existing cluster (passed through to the contract output)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "kubeconfig_path" {
  description = "Path to the kubeconfig used by the kubernetes/helm providers."
  type        = string
  default     = "~/.kube/config"
}

variable "ingress_hostname" {
  description = "Hostname served by the ingress."
  type        = string
}

variable "vault_addr" {
  description = "Vault address."
  type        = string
}

variable "pg_dsn_secret_ref" {
  description = "Vault KV ref of an existing DSN (postgres_mode = external)."
  type        = string
  default     = ""
}

variable "postgres_mode" {
  description = "cloudnativepg or external."
  type        = string
  default     = "external"
}

variable "install_vault" {
  description = "Install the official hashicorp/vault chart."
  type        = bool
  default     = false
}

variable "vault_dev" {
  description = "Run the installed Vault in dev mode (smoke/kind only)."
  type        = bool
  default     = false
}

variable "vault_chart_version" {
  description = "Pinned hashicorp/vault chart version."
  type        = string
  default     = "0.34.1"
}

variable "vault_image_tag" {
  description = "Pinned hashicorp/vault server image tag; must match the Vault version in docker-compose.yml (infra/cloud-pins.test.ts)."
  type        = string
  default     = "2.2.2"
}

variable "install_external_secrets" {
  description = "Install External Secrets Operator and the vault-backend ClusterSecretStore."
  type        = bool
  default     = true
}
