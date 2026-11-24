variable "name" {
  description = "Environment name prefix."
  type        = string
}

variable "location" {
  type    = string
  default = "nbg1"
}

variable "network_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "subnet_cidr" {
  type    = string
  default = "10.40.1.0/24"
}

variable "server_type" {
  type    = string
  default = "cx32"
}

variable "k3s_version" {
  description = "Pinned k3s release."
  type        = string
  default     = "v1.35.10+k3s1"
}

variable "domain" {
  description = "Base domain (DNS records are managed outside this stack)."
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
