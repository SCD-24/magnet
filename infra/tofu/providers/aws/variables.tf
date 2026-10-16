variable "name" {
  description = "Environment name prefix."
  type        = string
}

variable "region" {
  description = "AWS region."
  type        = string
}

variable "vpc_cidr" {
  type    = string
  default = "10.20.0.0/16"
}

variable "node_instance_type" {
  type    = string
  default = "t3.large"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "zone_name" {
  description = "Existing Route53 hosted zone name."
  type        = string
}

variable "subdomain" {
  description = "Subdomain of the zone served by the ingress."
  type        = string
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
