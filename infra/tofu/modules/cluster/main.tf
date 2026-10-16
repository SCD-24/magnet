resource "helm_release" "ingress_nginx" {
  name             = "ingress-nginx"
  repository       = "https://kubernetes.github.io/ingress-nginx"
  chart            = "ingress-nginx"
  version          = var.ingress_nginx_chart_version
  namespace        = "ingress-nginx"
  create_namespace = true
  # NodePort/ClusterIP services have no external address to wait for, so this never hangs on kind.
  wait    = true
  timeout = 600

  set {
    name  = "controller.service.type"
    value = var.ingress_service_type
  }
}

resource "helm_release" "cert_manager" {
  name             = "cert-manager"
  repository       = "https://charts.jetstack.io"
  chart            = "cert-manager"
  version          = var.cert_manager_chart_version
  namespace        = "cert-manager"
  create_namespace = true

  set {
    name  = "crds.enabled"
    value = "true"
  }
}

resource "helm_release" "external_secrets" {
  count            = var.install_external_secrets ? 1 : 0
  name             = "external-secrets"
  repository       = "https://charts.external-secrets.io"
  chart            = "external-secrets"
  version          = var.external_secrets_chart_version
  namespace        = "external-secrets"
  create_namespace = true

  set {
    name  = "installCRDs"
    value = "true"
  }
}

# ClusterSecretStore ships as a tiny local chart (not kubernetes_manifest) so planning
# works before the External Secrets CRDs exist.
resource "helm_release" "vault_backend" {
  count     = var.install_external_secrets ? 1 : 0
  name      = "vault-backend"
  chart     = "${path.module}/charts/cluster-secret-store"
  namespace = "external-secrets"

  values = [yamlencode({
    vaultAddr = var.vault_addr
    kvMount   = var.vault_kv_mount
    authPath  = var.vault_auth_path
    role      = var.vault_role
    serviceAccount = {
      name      = "external-secrets"
      namespace = "external-secrets"
    }
  })]

  depends_on = [helm_release.external_secrets]
}
