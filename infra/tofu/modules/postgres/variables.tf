variable "mode" {
  description = "cloudnativepg (in-cluster operator) or external (passthrough of an existing DSN secret ref)."
  type        = string
  default     = "cloudnativepg"

  validation {
    condition     = contains(["cloudnativepg", "external"], var.mode)
    error_message = "mode must be cloudnativepg or external."
  }
}

variable "dsn_secret_ref" {
  description = "Vault KV reference of an existing DSN (mode external)."
  type        = string
  default     = ""
}

variable "namespace" {
  description = "Namespace for the Postgres cluster."
  type        = string
  default     = "magnet-data"
}

variable "cnpg_chart_version" {
  description = "Pinned CloudNativePG helm chart version."
  type        = string
  default     = "0.29.1"
}

variable "pg_image" {
  description = "Pinned pgvector-capable PostgreSQL 18 image."
  type        = string
  default     = "ghcr.io/cloudnative-pg/postgresql:18.7-202611122305-standard-bookworm@sha256:2643d7a683334dea20ba3171634f303eaf023605e709aa0f60ccc6aebf9fda18"
}

variable "cluster_name" {
  description = "CNPG Cluster resource name."
  type        = string
  default     = "magnet-pg"
}

variable "instances" {
  description = "Number of Postgres instances."
  type        = number
  default     = 1
}

variable "storage_size" {
  description = "Persistent volume size."
  type        = string
  default     = "10Gi"
}

variable "vault_kv_mount" {
  description = "Vault KV v2 mount."
  type        = string
  default     = "secret"
}

variable "vault_kv_path" {
  description = "Path inside the KV mount for the admin DSN."
  type        = string
  default     = "magnet/postgres/admin"
}
