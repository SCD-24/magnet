locals {
  hostname = var.subdomain != "" ? "${var.subdomain}.${var.domain}" : var.domain
}

resource "helm_release" "issuer" {
  name      = "magnet-issuer"
  chart     = "${path.module}/charts/cluster-issuer"
  namespace = "cert-manager"

  values = [yamlencode({
    mode         = var.issuer_mode
    acmeEmail    = var.acme_email
    acmeServer   = var.acme_server
    ingressClass = var.ingress_class
  })]
}
