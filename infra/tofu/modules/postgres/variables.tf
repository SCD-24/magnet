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
  default     = "0.23.0"
}

variable "pg_image" {
  description = "Pinned pgvector-capable PostgreSQL 16 image."
  type        = string
  default     = "ghcr.io/cloudnative-pg/postgresql:16.15-202611090810-standard-bookworm@sha256:4f151a9907fd7e8e487e4dc28c53e84b3bced2bd77a1590c0daaf237bd9bc4d9"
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
