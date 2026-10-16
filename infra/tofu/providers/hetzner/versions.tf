terraform {
  required_version = ">= 1.10.0"

  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "= 1.49.1"
    }
    external = {
      source  = "hashicorp/external"
      version = "= 2.3.4"
    }
    tls = {
      source  = "hashicorp/tls"
      version = "= 4.0.6"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "= 2.36.0"
    }
    helm = {
      source  = "hashicorp/helm"
      version = "= 2.17.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "= 3.6.3"
    }
    vault = {
      source  = "hashicorp/vault"
      version = "= 4.5.0"
    }
  }
}
