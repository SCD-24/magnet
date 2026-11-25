# Traefik replaces the retired upstream ingress controller (#851). It serves the Kubernetes Ingress API
# through the "traefik" IngressClass; the Service is traefik/traefik (the provider modules read its
# load balancer address).
resource "helm_release" "traefik" {
  name             = "traefik"
  repository       = "https://traefik.github.io/charts"
  chart            = "traefik"
  version          = var.traefik_chart_version
  namespace        = "traefik"
  create_namespace = true
  # NodePort/ClusterIP services have no external address to wait for, so this never hangs on kind.
  wait    = true
  timeout = 600

  set {
    name  = "service.spec.type"
    value = var.ingress_service_type
  }

  # Ingresses name the class explicitly (ingress.className).
  set {
    name  = "ingressClass.isDefaultClass"
    value = "false"
  }

  # Unlike the retired controller (its default ssl-redirect), Traefik serves every router on :80 in cleartext
  # unless the entrypoint redirects. Send all plain HTTP to HTTPS, permanently, so /auth, api. and events. are never
  # served unencrypted. The chart key is ports.web.http.redirections (the schema rejects ports.web.redirections).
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

  # The chart publishes Keycloak by allow-list (/auth/realms/magnet, /auth/resources; #930), which only holds if a
  # Prefix path matches whole segments and an encoded slash cannot hide a ".." from the router: Traefik's default
  # is plain string-prefix matching, and %2F stays encoded unless refused. Both are asserted in
  # infra/helm-ingress-keycloak.test.ts.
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

  # Keep the cert-manager http01 solver (/.well-known/acme-challenge on :80) out of the redirect so the
  # self-check and Let's Encrypt validation still succeed.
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
