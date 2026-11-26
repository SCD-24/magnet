# Policy `magnet-oauth-broker` (#819, docs/architecture/adr/0002-per-service-vault-tokens.md).
# infra/vault/init.sh gives it to the $VAULT_OAUTH_BROKER_TOKEN token. No sys/, no auth/, no sudo.
# It writes and deletes connection credentials but never reads them: no read on creds/.
path "secret/data/users/+/creds/conn.*" {
  capabilities = ["create", "update"]
}

# OAuth refresh records: read, write and check-and-set writes (cas needs update only).
path "secret/data/users/+/oauth/conn.*" {
  capabilities = ["create", "read", "update"]
}

# The refresh sweep lists user ids, then each user's oauth/ folder. That reveals user ids, not secrets.
path "secret/metadata/users/" {
  capabilities = ["list"]
}

path "secret/metadata/users/+/oauth/" {
  capabilities = ["list"]
}

path "secret/metadata/users/+/creds/conn.*" {
  capabilities = ["delete"]
}

path "secret/metadata/users/+/oauth/conn.*" {
  capabilities = ["delete"]
}
