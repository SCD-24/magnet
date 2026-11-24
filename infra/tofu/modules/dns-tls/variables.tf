variable "domain" {
  description = "Base domain (or full hostname when subdomain is empty)."
  type        = string
}

variable "subdomain" {
  description = "Optional subdomain prefix."
  type        = string
  default     = ""
}

variable "issuer_mode" {
  description = "acme or selfsigned."
  type        = string
  default     = "selfsigned"

  validation {
    condition     = contains(["acme", "selfsigned"], var.issuer_mode)
    error_message = "issuer_mode must be acme or selfsigned."
  }
}

variable "acme_email" {
  description = "ACME account email."
  type        = string
  default     = ""
}

variable "acme_server" {
  description = "ACME directory URL."
  type        = string
  default     = "https://acme-v02.api.letsencrypt.org/directory"
}

variable "ingress_class" {
  description = "Ingress class used for HTTP-01 solving."
  type        = string
  default     = "traefik"
}
