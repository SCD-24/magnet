# Policy `magnet-erasure-worker` (#1430, E2 slice 2 part 5; docs/architecture/account-erasure.md,
# "Secrets inventory"). The identity of the account-erasure job that deletes every Vault key of one
# user. NOT wired yet: infra/vault/init.sh does not write it, the Helm chart does not ship it and no
# token carries it. Slice 3 adds the worker, its own Kubernetes service account role and the wiring.
#
# It can list and destroy, and nothing else. No `secret/data/` path: it can neither read a credential
# nor plant one. `delete` on the metadata path removes every version of a key. No sys/, auth/ or sudo.
# oauth-broker, model-gateway and egress-proxy keep their narrow policies and gain nothing from this.
path "secret/metadata/users/+/" {
  capabilities = ["list"]
}

path "secret/metadata/users/+/*" {
  capabilities = ["list", "delete"]
}
