locals {
  vault_provider_addr = var.vault_provider_addr != "" ? var.vault_provider_addr : var.vault_addr
  kubeconfig          = var.kubeconfig != "" ? var.kubeconfig : (var.kubeconfig_path != "" && fileexists(pathexpand(var.kubeconfig_path)) ? file(pathexpand(var.kubeconfig_path)) : "")
  vault_configure     = var.install_vault && var.vault_dev
}

provider "kubernetes" {
  config_path = var.kubeconfig_path
}

provider "helm" {
  kubernetes {
    config_path = var.kubeconfig_path
  }
}

# Token comes from the VAULT_TOKEN environment variable.
provider "vault" {
  address          = local.vault_provider_addr
  skip_child_token = true
}

# Initialising/unsealing a non-dev in-cluster Vault is out of scope.
resource "terraform_data" "guard" {
  lifecycle {
    precondition {
      condition     = !(var.install_vault && !var.vault_dev && var.postgres_mode == "cloudnativepg")
      error_message = "install_vault=true with vault_dev=false and postgres_mode=cloudnativepg is unsupported: a non-dev Vault must be initialised and unsealed out of band. Use vault_dev=true, an external Vault, or postgres_mode=external."
    }
  }
}

resource "helm_release" "vault" {
  count            = var.install_vault ? 1 : 0
  name             = "vault"
  repository       = "https://helm.releases.hashicorp.com"
  chart            = "vault"
  version          = var.vault_chart_version
  namespace        = "vault"
  create_namespace = true
  wait             = var.vault_dev

  set {
    name  = "server.dev.enabled"
    value = tostring(var.vault_dev)
  }

  set {
    name  = "server.image.tag"
    value = var.vault_image_tag
  }

  depends_on = [terraform_data.guard]
}

# Kubernetes auth so the External Secrets ClusterSecretStore becomes Ready (dev-mode Vault only).
resource "kubernetes_cluster_role_binding_v1" "vault_auth_delegator" {
  count = local.vault_configure ? 1 : 0

  metadata {
    name = "vault-auth-delegator"
  }

  role_ref {
    api_group = "rbac.authorization.k8s.io"
    kind      = "ClusterRole"
    name      = "system:auth-delegator"
  }

  subject {
    kind      = "ServiceAccount"
    name      = "vault"
    namespace = "vault"
  }

  depends_on = [helm_release.vault]
}

resource "vault_auth_backend" "kubernetes" {
  count = local.vault_configure ? 1 : 0
  type  = "kubernetes"
  path  = "kubernetes"

  depends_on = [helm_release.vault]
}

resource "vault_kubernetes_auth_backend_config" "kubernetes" {
  count                  = local.vault_configure ? 1 : 0
  backend                = vault_auth_backend.kubernetes[0].path
  kubernetes_host        = "https://kubernetes.default.svc:443"
  disable_iss_validation = true

  depends_on = [kubernetes_cluster_role_binding_v1.vault_auth_delegator]
}

resource "vault_policy" "magnet_read" {
  count = local.vault_configure ? 1 : 0
  name  = "magnet-read"

  policy = <<-EOT
    path "secret/data/magnet/*" {
      capabilities = ["read"]
    }
    path "secret/metadata/magnet/*" {
      capabilities = ["read", "list"]
    }
  EOT

  depends_on = [helm_release.vault]
}

resource "vault_kubernetes_auth_backend_role" "external_secrets" {
  count                            = local.vault_configure ? 1 : 0
  backend                          = vault_auth_backend.kubernetes[0].path
  role_name                        = "external-secrets"
  bound_service_account_names      = ["external-secrets"]
  bound_service_account_namespaces = ["external-secrets"]
  token_policies                   = [vault_policy.magnet_read[0].name]
  token_ttl                        = 3600

  depends_on = [vault_kubernetes_auth_backend_config.kubernetes]
}

module "cluster" {
  source = "../../modules/cluster"

  kubeconfig               = local.kubeconfig
  vault_addr               = var.vault_addr
  install_external_secrets = var.install_external_secrets
  ingress_service_type     = var.ingress_service_type

  depends_on = [helm_release.vault, vault_kubernetes_auth_backend_role.external_secrets]
}

module "postgres" {
  source = "../../modules/postgres"

  mode           = var.postgres_mode
  dsn_secret_ref = var.pg_dsn_secret_ref

  depends_on = [helm_release.vault, terraform_data.guard]
}

module "dns_tls" {
  source = "../../modules/dns-tls"

  domain = var.ingress_hostname

  depends_on = [module.cluster]
}
