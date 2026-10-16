# cluster

Installs pinned ingress-nginx, cert-manager and External Secrets Operator via helm, plus the
`vault-backend` ClusterSecretStore (Vault kubernetes auth at `vault_addr`). Outputs `kubeconfig` (sensitive).
