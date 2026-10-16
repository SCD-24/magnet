provider "hcloud" {}

resource "hcloud_network" "net" {
  name     = var.name
  ip_range = var.network_cidr
}

resource "hcloud_network_subnet" "subnet" {
  network_id   = hcloud_network.net.id
  type         = "cloud"
  network_zone = "eu-central"
  ip_range     = var.subnet_cidr
}

module "network" {
  source = "../../modules/network"

  name       = var.name
  cidr       = var.network_cidr
  network_id = tostring(hcloud_network.net.id)
  subnet_ids = [tostring(hcloud_network_subnet.subnet.id)]
}

resource "tls_private_key" "ssh" {
  algorithm = "ED25519"
}

resource "hcloud_ssh_key" "k3s" {
  name       = var.name
  public_key = tls_private_key.ssh.public_key_openssh
}

resource "hcloud_server" "k3s" {
  name        = "${var.name}-k3s"
  server_type = var.server_type
  image       = "ubuntu-24.04"
  location    = var.location
  ssh_keys    = [hcloud_ssh_key.k3s.id]

  user_data = <<-EOT
    #cloud-config
    runcmd:
      - curl -sfL https://get.k3s.io | INSTALL_K3S_VERSION=${var.k3s_version} INSTALL_K3S_EXEC="server --disable traefik --tls-san $(curl -s http://169.254.169.254/hetzner/v1/metadata/public-ipv4)" sh -
  EOT

  network {
    network_id = hcloud_network.net.id
  }

  depends_on = [hcloud_network_subnet.subnet]
}

# Fetches /etc/rancher/k3s/k3s.yaml over SSH (requires bash, ssh, jq on the runner).
data "external" "kubeconfig" {
  program = ["bash", "${path.module}/scripts/fetch-kubeconfig.sh"]

  query = {
    host = hcloud_server.k3s.ipv4_address
    key  = tls_private_key.ssh.private_key_openssh
  }
}

locals {
  kubeconfig = replace(base64decode(data.external.kubeconfig.result.kubeconfig_b64), "127.0.0.1", hcloud_server.k3s.ipv4_address)
  kc         = yamldecode(local.kubeconfig)
  kc_host    = local.kc.clusters[0].cluster.server
  kc_ca      = base64decode(local.kc.clusters[0].cluster["certificate-authority-data"])
  kc_cert    = base64decode(local.kc.users[0].user["client-certificate-data"])
  kc_key     = base64decode(local.kc.users[0].user["client-key-data"])
}

provider "kubernetes" {
  host                   = local.kc_host
  cluster_ca_certificate = local.kc_ca
  client_certificate     = local.kc_cert
  client_key             = local.kc_key
}

provider "helm" {
  kubernetes {
    host                   = local.kc_host
    cluster_ca_certificate = local.kc_ca
    client_certificate     = local.kc_cert
    client_key             = local.kc_key
  }
}

# Token comes from the VAULT_TOKEN environment variable.
provider "vault" {
  address          = local.vault_provider_addr
  skip_child_token = true
}

module "cluster" {
  source = "../../modules/cluster"

  kubeconfig = local.kubeconfig
  vault_addr = var.vault_addr
}

module "postgres" {
  source = "../../modules/postgres"

  mode = "cloudnativepg"

  depends_on = [module.cluster]
}

module "dns_tls" {
  source = "../../modules/dns-tls"

  domain      = var.domain
  subdomain   = var.subdomain
  issuer_mode = "acme"
  acme_email  = var.acme_email

  depends_on = [module.cluster]
}
