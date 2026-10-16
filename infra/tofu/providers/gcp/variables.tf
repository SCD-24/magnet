variable "name" {
  description = "Environment name prefix."
  type        = string
}

variable "project" {
  description = "GCP project id."
  type        = string
}

variable "region" {
  type = string
}

variable "subnet_cidr" {
  type    = string
  default = "10.30.0.0/20"
}

variable "db_tier" {
  type    = string
  default = "db-custom-2-7680"
}

variable "dns_zone_name" {
  description = "Existing Cloud DNS managed zone name."
  type        = string
}

variable "zone_domain" {
  description = "Domain of the managed zone (no trailing dot)."
  type        = string
}

variable "subdomain" {
  type = string
}

variable "acme_email" {
  type = string
}

variable "vault_addr" {
  description = "External Vault address."
  type        = string
}

variable "vault_kv_mount" {
  type    = string
  default = "secret"
}

variable "vault_kv_path" {
  type    = string
  default = "magnet/postgres/admin"
}
