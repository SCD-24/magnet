# cluster

Installs pinned ingress-nginx, cert-manager and External Secrets Operator via helm, plus the
`vault-backend` ClusterSecretStore (Vault kubernetes auth at `vault_addr`). Outputs `kubeconfig` (sensitive).

| Chart            | Pin       | Notes                                                                                                                   |
| ---------------- | --------- | ----------------------------------------------------------------------------------------------------------------------- |
| ingress-nginx    | `4.15.1`  | Controller 1.15.1. The project is retired upstream (no further fixes): a replacement ingress controller is a follow-up. |
| cert-manager     | `v1.21.3` | Supports Kubernetes 1.33 to 1.36.                                                                                       |
| external-secrets | `2.15.0`  | Serves only `external-secrets.io/v1`; `v1beta1` is no longer served, so the ClusterSecretStore uses `v1`.               |

The clusters run Kubernetes 1.35 (EKS `cluster_version`, Hetzner `k3s_version`), the newest minor that
ingress-nginx 4.15.1, cert-manager 1.21 and CloudNativePG 1.30 all support. `infra/cloud-pins.test.ts`
checks these pins against each other.

Upgrading from External Secrets 0.x: ESO 2.x stops serving `v1beta1`. Move every stored `v1beta1`
object to `v1` before the upgrade (the Helm chart picks `v1` when the cluster serves it).
