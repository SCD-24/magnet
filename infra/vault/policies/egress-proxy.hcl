# Policy `magnet-egress-proxy` (#819, docs/architecture/adr/0002-per-service-vault-tokens.md).
# infra/vault/init.sh gives it to the $VAULT_EGRESS_PROXY_TOKEN token. Read only: no write, no delete,
# no list, no sys/, no auth/, no sudo. creds/* covers both user.* and connection conn.* handles.
path "secret/data/users/+/creds/*" {
  capabilities = ["read"]
}

path "secret/data/users/+/hosts/*" {
  capabilities = ["read"]
}
