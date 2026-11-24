# Policy of the Compose services token (model-gateway, oauth-broker, egress-proxy) that
# infra/vault/init.sh creates as $VAULT_DEV_ROOT_TOKEN. It is NOT root: no sys/, no auth/, no sudo.
# Only users' secrets (KV v2 at secret/) are reachable. See #787 and #819.
path "secret/data/users/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/metadata/users/*" {
  capabilities = ["read", "list", "delete"]
}
