variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "state_bucket_name" {
  description = "Globally unique name of the state bucket."
  type        = string
}

variable "github_repo" {
  description = "GitHub repository trusted by the OIDC roles."
  type        = string
  default     = "SCD-24/magnet"
}

variable "environments" {
  description = "Environments that get a KMS key and CI roles."
  type        = set(string)
  default     = ["staging", "prod"]
}
