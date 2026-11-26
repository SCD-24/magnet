# providers/aws

VPC + EKS (pinned terraform-aws-modules) + RDS PostgreSQL 18 + Route53 record. The admin password is a
`random_password` written straight to Vault KV. Vault is external (`vault_addr`: in-cluster address for the
ClusterSecretStore and the contract output).

- `vault_provider_addr` (default = `vault_addr`) is the address the vault provider uses from where tofu
  runs; authenticate with the `VAULT_TOKEN` environment variable.
- `plan_role_arn` (optional): CI plan role granted EKS read access (AmazonEKSAdminViewPolicy, cluster scope;
  Helm release state lives in Secrets, which the plain View policy cannot read). Plan also needs
  a read-capable `VAULT_TOKEN`.
- `engine_version = "18"` takes the RDS default 18.x minor; RDS for PostgreSQL 18.6 ships pgvector 0.8.2
  (the CNPG and local images ship 0.8.7). `allow_major_version_upgrade = true` with `apply_immediately` left
  false, so a major upgrade of an existing instance runs in the next maintenance window.
- NetworkPolicy enforcement (#961): the `module "eks"` block manages the `vpc-cni` addon with
  `enableNetworkPolicy = "true"`, so the chart's NetworkPolicies (Keycloak, Temporal) are enforced.
  Without it the EKS VPC CNI ignores them. It needs the VPC CNI addon v1.14 or newer, Kubernetes 1.25 or
  newer (`cluster_version` is 1.35) and a node kernel 5.10 or newer (AL2023 nodes). The addon version is
  the EKS default for the cluster version (`most_recent` is not set). On an existing cluster the first apply
  takes over the self-managed `aws-node` DaemonSet and restarts it; every NetworkPolicy already in the cluster
  starts being enforced from then on, so plan a staging check before prod.
  - Rollback: removing the addon block does not turn enforcement off (the addon is kept, `preserve` is
    true). Set `enableNetworkPolicy = "false"` in the addon configuration, or disable the chart's two
    policies (`networkPolicy.keycloak.enabled` and `networkPolicy.temporalFrontend.enabled` set to false).
  - Standard mode is allow-first: a new pod runs allow-all until the agent has programmed its policy. Set
    `NETWORK_POLICY_ENFORCING_MODE=strict` on `aws-node` if that gap matters.
  - The first apply takes over `aws-node` (`resolve_conflicts_on_create` is OVERWRITE) and overwrites
    manual settings on it, such as prefix delegation, custom networking or warm IP targets. Nothing in
    this repo customises `aws-node`; re-apply any hand-set env through the addon configuration.
  - Health-check risk: the Keycloak probes use port 9000 (`http-internal`) and the Temporal frontend,
    history and matching probes use the gRPC port (`tcpSocket: rpc`). The network policy agent has had
    bugs that dropped kubelet probes (aws/amazon-vpc-cni-k8s#2571, aws/aws-network-policy-agent#139).
    Not verified for the addon version EKS picks for 1.35. If it still happens, Keycloak crash-loops
    (login outage) and Temporal restarts (workflow outage).
  - Metrics scrapers: Keycloak port 9000 and the Temporal metrics ports are denied for any scraper,
    because `extraIngress` and `extraInternalIngress` are empty. Add the scraper to those lists before
    applying where one runs.
- Staging check list before prod (after the apply):
  1. `aws-node` pods are 2/2 Running.
  2. `kubectl get policyendpoints -A` lists the three policies (`keycloak`, `temporal-frontend`,
     `temporal-internal`).
  3. Keycloak and the Temporal pods stay Ready for more than 10 minutes (kubelet probes still pass).
  4. A pod outside the allow-list is refused (timeout) on `keycloak-http:80` and `temporal-frontend:7233`,
     while platform-api login and an agent-worker workflow still work.
- `skip_final_snapshot` (default false): the RDS final snapshot id is `<name>-final-<8 hex>` (random suffix, see `random_id.snapshot`).
