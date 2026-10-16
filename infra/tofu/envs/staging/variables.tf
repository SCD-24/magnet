variable "kms_key_id" {
  description = "KMS key id/alias used for state and plan encryption (from bootstrap)."
  type        = string
}

variable "name" {
  type = string
}

variable "region" {
  type = string
}

variable "zone_name" {
  type = string
}

variable "subdomain" {
  type = string
}

variable "acme_email" {
  type = string
}

variable "vault_addr" {
  type = string
}

variable "plan_role_arn" {
  description = "CI plan role ARN (bootstrap output plan_role_arns[<env>]); empty = none."
  type        = string
  default     = ""
}
