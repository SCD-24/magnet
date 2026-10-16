variable "state_passphrase" {
  description = "State/plan encryption passphrase (set via TF_VAR_state_passphrase)."
  type        = string
  sensitive   = true
}

variable "kubeconfig_path" {
  type = string
}

variable "ingress_hostname" {
  type = string
}

variable "vault_addr" {
  type = string
}

variable "pg_dsn_secret_ref" {
  type    = string
  default = ""
}

variable "postgres_mode" {
  type = string
}

variable "install_vault" {
  type = bool
}

variable "vault_dev" {
  type = bool
}

variable "install_external_secrets" {
  type = bool
}
