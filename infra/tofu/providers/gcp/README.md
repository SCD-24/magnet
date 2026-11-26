# providers/gcp

VPC + GKE + Cloud SQL PostgreSQL 18 + Cloud DNS record. The admin password is a `random_password`
written straight to Vault KV. Vault is external (`vault_addr`). Cloud SQL for PostgreSQL 18 supports
pgvector 0.8.5 (the CNPG and local images ship 0.8.7).

- NetworkPolicy enforcement (#961): GKE ignores Kubernetes NetworkPolicy unless the cluster enables it, so
  `google_container_cluster.gke` sets `network_policy { enabled = true, provider = "CALICO" }` and the
  `network_policy_config` addon, and the chart's NetworkPolicies (Keycloak, Temporal) are enforced.
  - On an existing cluster the apply is in place, but GKE recreates the nodes (a rolling node restart) once
    enforcement is switched on for the node pools. Plan it in a window and check staging first.
  - Dataplane V2 (`datapath_provider = "ADVANCED_DATAPATH"`) is the other way to get enforcement; it is
    ForceNew (replaces the cluster) and cannot be combined with the `network_policy` block, so it is not used.
  - Not verified: no `tofu plan` or `apply`, no live GKE check that a pod outside the allow-list is blocked.
