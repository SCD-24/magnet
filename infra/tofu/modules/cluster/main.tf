resource "helm_release" "traefik" {
  name             = "traefik"
  repository       = "https://traefik.github.io/charts"
  chart            = "traefik"
  version          = var.traefik_chart_version
  namespace        = "traefik"
  create_namespace = true
  wait             = true
  timeout          = 600

  values = [yamlencode({
    extraObjects = [{
      apiVersion = "traefik.io/v1alpha1"
      kind       = "Middleware"
      metadata = {
        name      = "hsts"
        namespace = "traefik"
      }
      spec = {
        headers = {
          stsSeconds           = 31536000
          stsIncludeSubdomains = true
        }
      }
    }]
    ports = {
      websecure = {
        http = {
          middlewares = ["traefik-hsts@kubernetescrd"]
        }
      }
    }
  })]

  set {
    name  = "service.spec.type"
    value = var.ingress_service_type
  }

  set {
    name  = "ingressClass.isDefaultClass"
    value = "false"
  }

  set {
    name  = "ports.web.http.redirections.entryPoint.to"
    value = "websecure"
  }

  set {
    name  = "ports.web.http.redirections.entryPoint.scheme"
    value = "https"
  }

  set {
    name  = "ports.web.http.redirections.entryPoint.permanent"
    value = "true"
  }

  set {
    name  = "providers.kubernetesIngress.strictPrefixMatching"
    value = "true"
  }

  set {
    name  = "ports.websecure.http.encodedCharacters.allowEncodedSlash"
    value = "false"
  }

  set {
    name  = "ports.websecure.http.encodedCharacters.allowEncodedBackSlash"
    value = "false"
  }

  set {
    name  = "ports.web.allowACMEByPass"
    value = "true"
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
