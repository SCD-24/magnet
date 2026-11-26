provider "google" {
  project = var.project
  region  = var.region
}

data "google_client_config" "default" {}

resource "google_compute_network" "vpc" {
  name                    = var.name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "subnet" {
  name          = var.name
  network       = google_compute_network.vpc.id
  ip_cidr_range = var.subnet_cidr
  region        = var.region
}

module "network" {
  source = "../../modules/network"

  name       = var.name
  cidr       = var.subnet_cidr
  network_id = google_compute_network.vpc.id
  subnet_ids = [google_compute_subnetwork.subnet.id]
}

resource "google_container_cluster" "gke" {
  name                = var.name
  location            = var.region
  network             = module.network.network_id
  subnetwork          = module.network.subnet_ids[0]
  initial_node_count  = 1
  deletion_protection = true

  ip_allocation_policy {}

  # GKE does not enforce Kubernetes NetworkPolicy unless the cluster turns it on, so the chart's
  # policies (Keycloak #936, Temporal #906) would be inert here (#961). Calico (the network_policy
  # block plus the addon) is an in-place change; Dataplane V2 (the advanced datapath provider) is
  # ForceNew and would replace the cluster, and it cannot be combined with this block.
  network_policy {
    enabled  = true
    provider = "CALICO"
  }

  addons_config {
    network_policy_config {
      disabled = false
    }
  }
}

locals {
  gke_host = "https://${google_container_cluster.gke.endpoint}"
  gke_ca   = base64decode(google_container_cluster.gke.master_auth[0].cluster_ca_certificate)
  kubeconfig = yamlencode({
    apiVersion      = "v1"
    kind            = "Config"
    current-context = var.name
    clusters = [{
      name = var.name
      cluster = {
        server                     = local.gke_host
        certificate-authority-data = google_container_cluster.gke.master_auth[0].cluster_ca_certificate
      }
    }]
    contexts = [{
      name    = var.name
      context = { cluster = var.name, user = var.name }
    }]
    users = [{
      name = var.name
      user = {
        exec = {
          apiVersion         = "client.authentication.k8s.io/v1beta1"
          command            = "gke-gcloud-auth-plugin"
          installHint        = "Install gke-gcloud-auth-plugin: https://cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl#install_plugin"
          provideClusterInfo = true
        }
      }
    }]
  })
}

provider "kubernetes" {
  host                   = local.gke_host
  cluster_ca_certificate = local.gke_ca
  token                  = data.google_client_config.default.access_token
}

provider "helm" {
  kubernetes {
    host                   = local.gke_host
    cluster_ca_certificate = local.gke_ca
    token                  = data.google_client_config.default.access_token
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

  depends_on = [google_container_cluster.gke]
}

resource "random_password" "db" {
  length  = 32
  special = false
}

# Private services access so Cloud SQL gets a private IP only.
resource "google_compute_global_address" "private_services" {
  name          = "${var.name}-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.vpc.id
}

resource "google_service_networking_connection" "private_services" {
  network                 = google_compute_network.vpc.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services.name]
}

resource "google_sql_database_instance" "pg" {
  name                = "${var.name}-pg"
  region              = var.region
  database_version    = "POSTGRES_18"
  deletion_protection = true

  settings {
    # Cloud SQL defaults PostgreSQL 16+ instances to Enterprise Plus, which does not offer custom tiers such as the default db_tier db-custom-2-7680.
    edition = "ENTERPRISE"
    tier    = var.db_tier

    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.vpc.id
    }
  }

  depends_on = [google_service_networking_connection.private_services]
}

resource "google_sql_user" "admin" {
  name     = "postgres"
  instance = google_sql_database_instance.pg.name
  password = random_password.db.result
}

resource "vault_kv_secret_v2" "admin_dsn" {
  mount = var.vault_kv_mount
  name  = var.vault_kv_path

  data_json = jsonencode({
    dsn      = "postgresql://postgres:${random_password.db.result}@${google_sql_database_instance.pg.private_ip_address}:5432/postgres"
    host     = google_sql_database_instance.pg.private_ip_address
    password = random_password.db.result
    port     = 5432
    username = "postgres"
  })
}

module "postgres" {
  source = "../../modules/postgres"

  mode           = "external"
  dsn_secret_ref = "${var.vault_kv_mount}/${vault_kv_secret_v2.admin_dsn.name}"
}

module "dns_tls" {
  source = "../../modules/dns-tls"

  domain      = var.zone_domain
  subdomain   = var.subdomain
  issuer_mode = "acme"
  acme_email  = var.acme_email

  depends_on = [module.cluster]
}

data "kubernetes_service_v1" "ingress" {
  metadata {
    name      = "traefik"
    namespace = "traefik"
  }

  depends_on = [module.cluster]
}

resource "google_dns_record_set" "ingress" {
  managed_zone = var.dns_zone_name
  name         = "${module.dns_tls.ingress_hostname}."
  type         = "A"
  ttl          = 300
  rrdatas      = [data.kubernetes_service_v1.ingress.status[0].load_balancer[0].ingress[0].ip]
}
