variable "name" {
  description = "Logical network name."
  type        = string
}

variable "cidr" {
  description = "Network CIDR block."
  type        = string
}

variable "network_id" {
  description = "Identifier of the network created by the provider implementation (passthrough)."
  type        = string
  default     = ""
}

variable "subnet_ids" {
  description = "Subnet identifiers created by the provider implementation (passthrough)."
  type        = list(string)
  default     = []
}
