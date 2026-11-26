# Policy `magnet-model-gateway` (#819, docs/architecture/adr/0002-per-service-vault-tokens.md).
# infra/vault/init.sh gives it to the $VAULT_MODEL_GATEWAY_TOKEN token. No sys/, no auth/, no sudo, no list.
# model-gateway is the write path for users' LLM keys, sign-in flows and user credentials.
path "secret/data/users/+/llm/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/llm-pending/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/creds/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/hosts/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/metadata/users/+/llm/*" {
  capabilities = ["delete"]
}

path "secret/metadata/users/+/llm-pending/*" {
  capabilities = ["delete"]
}

# read: the presence check on a credential (readPresence) reads metadata only.
path "secret/metadata/users/+/creds/*" {
  capabilities = ["read", "delete"]
}

# delete: writeIndex removes a host index through a metadata DELETE when its last route goes.
path "secret/metadata/users/+/hosts/*" {
  capabilities = ["delete"]
}
