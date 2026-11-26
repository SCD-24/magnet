provider "aws" {
  region = var.region
}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 2)
}

module "vpc" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.16.0"

  name                = var.name
  cidr                = var.vpc_cidr
  azs                 = local.azs
  private_subnets     = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 4, i)]
  public_subnets      = [for i, _ in local.azs : cidrsubnet(var.vpc_cidr, 4, i + 8)]
  enable_nat_gateway  = true
  single_nat_gateway  = true
  public_subnet_tags  = { "kubernetes.io/role/elb" = "1" }
  private_subnet_tags = { "kubernetes.io/role/internal-elb" = "1" }
}

module "network" {
  source = "../../modules/network"

  name       = var.name
  cidr       = var.vpc_cidr
  network_id = module.vpc.vpc_id
  subnet_ids = module.vpc.private_subnets
}

module "eks" {
  source  = "terraform-aws-modules/eks/aws"
  version = "20.31.0"

  cluster_name                             = var.name
  cluster_version                          = "1.35"
  vpc_id                                   = module.network.network_id
  subnet_ids                               = module.network.subnet_ids
  cluster_endpoint_public_access           = true
  enable_cluster_creator_admin_permissions = true

  cluster_addons = {
    # The VPC CNI does not enforce Kubernetes NetworkPolicy unless this is set, so the chart's policies
    # (Keycloak #936, Temporal #906) would be inert on EKS (#961). Managing the addon here adopts the
    # self-managed aws-node (resolve_conflicts_on_create = OVERWRITE) and rolls the aws-node DaemonSet.
    vpc-cni = {
      configuration_values = jsonencode({
        enableNetworkPolicy = "true"
      })
    }
  }

  eks_managed_node_groups = {
    default = {
      # EKS ships no Amazon Linux 2 AMIs from Kubernetes 1.33 on, so pin AL2023 explicitly.
      ami_type       = "AL2023_x86_64_STANDARD"
      instance_types = [var.node_instance_type]
      min_size       = 1
      max_size       = 3
      desired_size   = 2
    }
  }
}

provider "kubernetes" {
  host                   = module.eks.cluster_endpoint
  cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)

  exec {
    api_version = "client.authentication.k8s.io/v1beta1"
    command     = "aws"
    args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name]
  }
}

provider "helm" {
  kubernetes {
    host                   = module.eks.cluster_endpoint
    cluster_ca_certificate = base64decode(module.eks.cluster_certificate_authority_data)

    exec {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--cluster-name", module.eks.cluster_name]
    }
  }
}

# Token comes from the VAULT_TOKEN environment variable.
provider "vault" {
  address          = local.vault_provider_addr
  skip_child_token = true
}

locals {
  kubeconfig = yamlencode({
    apiVersion      = "v1"
    kind            = "Config"
    current-context = var.name
    clusters = [{
      name = var.name
      cluster = {
        server                     = module.eks.cluster_endpoint
        certificate-authority-data = module.eks.cluster_certificate_authority_data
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
          apiVersion = "client.authentication.k8s.io/v1beta1"
          command    = "aws"
          args       = ["eks", "get-token", "--cluster-name", module.eks.cluster_name]
        }
      }
    }]
  })
}

module "cluster" {
  source = "../../modules/cluster"

  kubeconfig = local.kubeconfig
  vault_addr = var.vault_addr

  depends_on = [module.eks]
}

resource "random_password" "db" {
  length  = 32
  special = false
}

resource "aws_security_group" "db" {
  name   = "${var.name}-db"
  vpc_id = module.vpc.vpc_id

  ingress {
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }
}

resource "aws_db_subnet_group" "db" {
  name       = var.name
  subnet_ids = module.network.subnet_ids
}

resource "random_id" "snapshot" {
  byte_length = 4

  keepers = {
    identifier = "${var.name}-pg"
  }
}

resource "aws_db_instance" "pg" {
  identifier             = "${var.name}-pg"
  engine                 = "postgres"
  engine_version         = "18"
  instance_class         = var.db_instance_class
  allocated_storage      = 20
  storage_encrypted      = true
  username               = "postgres"
  password               = random_password.db.result
  db_subnet_group_name   = aws_db_subnet_group.db.name
  vpc_security_group_ids = [aws_security_group.db.id]
  skip_final_snapshot    = var.skip_final_snapshot

  allow_major_version_upgrade = true

  final_snapshot_identifier = var.skip_final_snapshot ? null : "${var.name}-final-${random_id.snapshot.hex}"
}

resource "vault_kv_secret_v2" "admin_dsn" {
  mount = var.vault_kv_mount
  name  = var.vault_kv_path

  data_json = jsonencode({
    dsn      = "postgresql://postgres:${random_password.db.result}@${aws_db_instance.pg.address}:5432/postgres"
    host     = aws_db_instance.pg.address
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

  domain      = var.zone_name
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

data "aws_route53_zone" "zone" {
  name = var.zone_name
}

resource "aws_route53_record" "ingress" {
  zone_id = data.aws_route53_zone.zone.zone_id
  name    = module.dns_tls.ingress_hostname
  type    = "CNAME"
  ttl     = 300
  records = [data.kubernetes_service_v1.ingress.status[0].load_balancer[0].ingress[0].hostname]
}
