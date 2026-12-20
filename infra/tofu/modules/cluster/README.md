# cluster

Installs pinned Traefik (the ingress controller), cert-manager and External Secrets Operator via helm, plus the
`vault-backend` ClusterSecretStore (Vault kubernetes auth at `vault_addr`). Outputs `kubeconfig` (sensitive).

| Chart            | Pin       | Notes                                                                                                                                                          |
| ---------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| traefik          | `42.4.3`  | Controller v3.7.20 (chart `kubeVersion` >=1.30). Replaces ingress-nginx, retired upstream. IngressClass and Service are named `traefik` (namespace `traefik`). |
| cert-manager     | `v1.21.3` | Supports Kubernetes 1.33 to 1.36.                                                                                                                              |
| external-secrets | `2.15.0`  | Serves only `external-secrets.io/v1`; `v1beta1` is no longer served, so the ClusterSecretStore uses `v1`.                                                      |

Traefik sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` on every `websecure` response, from a
`Middleware` named `hsts` in the `traefik` namespace that the chart creates through `extraObjects`. The app Ingress of the
`magnet` chart is pinned to the `websecure` entrypoint when `ingress.tls.enabled`, so `/.well-known/acme-challenge/` on
the app hosts is never served over plain HTTP; the cert-manager solver Ingress keeps all entrypoints.

The clusters run Kubernetes 1.35 (EKS `cluster_version`, Hetzner `k3s_version`), the newest minor that
Traefik 42.4.3, cert-manager 1.21 and CloudNativePG 1.30 all support. `infra/cloud-pins.test.ts`
checks these pins against each other.

Upgrading from External Secrets 0.x: ESO 2.x stops serving `v1beta1`. Move every stored `v1beta1`
object to `v1` before the upgrade (the Helm chart picks `v1` when the cluster serves it).
