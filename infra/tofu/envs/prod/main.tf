module "env" {
  source = "../../providers/aws"

  name       = var.name
  region     = var.region
  zone_name  = var.zone_name
  subdomain  = var.subdomain
  acme_email = var.acme_email
  vault_addr = var.vault_addr

  plan_role_arn = var.plan_role_arn
}
