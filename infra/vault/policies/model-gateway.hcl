# Policy `magnet-model-gateway` (#819, docs/architecture/adr/0002-per-service-vault-tokens.md).
# infra/vault/init.sh gives it to the $VAULT_MODEL_GATEWAY_TOKEN token. No sys/, no auth/, no sudo, no list.
# model-gateway is the write path for users' LLM keys, sign-in flows and user credentials.
path "secret/data/users/+/llm/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/llm-pending/*" {
  capabilities = ["create", "read", "update"]
}

# creds/: only the two handle families model-gateway writes. conn.* belongs to oauth-broker
# (#819 F1): no grant here, so a model-gateway token cannot read, replace or delete OAuth tokens.
# user.<name>: user secrets (secrets.ts HANDLE_PREFIX). web-search: CREDENTIAL_HANDLES (config.ts).
path "secret/data/users/+/creds/user.*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/creds/web-search" {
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

# delete: deleteUserSecret removes a user secret.
path "secret/metadata/users/+/creds/user.*" {
  capabilities = ["delete"]
}

# read: the presence check (hasHandle -> readPresence) reads metadata only, for CREDENTIAL_HANDLES.
path "secret/metadata/users/+/creds/web-search" {
  capabilities = ["read", "delete"]
}

# delete: a host index with no route and no generation to keep is removed through a metadata DELETE.
path "secret/metadata/users/+/hosts/*" {
  capabilities = ["delete"]
}
