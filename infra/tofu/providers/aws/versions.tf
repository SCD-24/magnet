terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 5.82.2"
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
    # Transitive requirements of terraform-aws-modules/eks 20.31.0, pinned exactly.
    tls = {
      source  = "hashicorp/tls"
      version = "= 4.0.6"
    }
    time = {
      source  = "hashicorp/time"
      version = "= 0.12.1"
    }
    cloudinit = {
      source  = "hashicorp/cloudinit"
      version = "= 2.3.5"
    }
    null = {
      source  = "hashicorp/null"
      version = "= 3.2.3"
    }
    vault = {
      source  = "hashicorp/vault"
      version = "= 4.5.0"
    }
  }
}
