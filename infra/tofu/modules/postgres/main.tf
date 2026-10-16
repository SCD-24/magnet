locals {
  cnpg = var.mode == "cloudnativepg"
}

resource "random_password" "admin" {
  count   = local.cnpg ? 1 : 0
  length  = 32
  special = false
}

resource "kubernetes_namespace_v1" "data" {
  count = local.cnpg ? 1 : 0

  metadata {
    name = var.namespace
  }
}

resource "helm_release" "cnpg" {
  count            = local.cnpg ? 1 : 0
  name             = "cnpg"
  repository       = "https://cloudnative-pg.github.io/charts"
  chart            = "cloudnative-pg"
  version          = var.cnpg_chart_version
  namespace        = "cnpg-system"
  create_namespace = true
  wait             = true
}

resource "kubernetes_secret_v1" "superuser" {
  count = local.cnpg ? 1 : 0

  metadata {
    name      = "${var.cluster_name}-superuser"
    namespace = kubernetes_namespace_v1.data[0].metadata[0].name
  }

  type = "kubernetes.io/basic-auth"
  data = {
    username = "postgres"
    password = random_password.admin[0].result
  }
}

# Cluster CR ships as a tiny local chart (not kubernetes_manifest) so planning works
# before the CNPG CRDs exist.
resource "helm_release" "cluster" {
  count     = local.cnpg ? 1 : 0
  name      = var.cluster_name
  chart     = "${path.module}/charts/cnpg-cluster"
  namespace = kubernetes_namespace_v1.data[0].metadata[0].name

  values = [yamlencode({
    clusterName     = var.cluster_name
    instances       = var.instances
    image           = var.pg_image
    superuserSecret = kubernetes_secret_v1.superuser[0].metadata[0].name
    storageSize     = var.storage_size
  })]

  depends_on = [helm_release.cnpg, kubernetes_secret_v1.superuser]
}

resource "terraform_data" "dsn_guard" {
  input = var.dsn_secret_ref

  lifecycle {
    precondition {
      condition     = var.mode != "external" || var.dsn_secret_ref != ""
      error_message = "mode = external requires a non-empty dsn_secret_ref."
    }
  }
}

# Admin DSN goes straight to Vault; only the reference is ever output.
# Roles and databases are NOT created here (handled by the app's migrations/bootstrap).
resource "vault_kv_secret_v2" "admin_dsn" {
  count = local.cnpg ? 1 : 0
  mount = var.vault_kv_mount
  name  = var.vault_kv_path

  data_json = jsonencode({
    dsn      = "postgresql://postgres:${random_password.admin[0].result}@${var.cluster_name}-rw.${var.namespace}.svc:5432/postgres"
    host     = "${var.cluster_name}-rw.${var.namespace}.svc"
    password = random_password.admin[0].result
    port     = 5432
    username = "postgres"
  })
}

locals {
  secret_ref = local.cnpg ? "${var.vault_kv_mount}/${var.vault_kv_path}" : terraform_data.dsn_guard.output
}
