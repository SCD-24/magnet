path "secret/data/users/+/llm/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/data/users/+/llm-pending/*" {
  capabilities = ["create", "read", "update"]
}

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

path "secret/metadata/users/+/creds/user.*" {
  capabilities = ["delete"]
}

path "secret/metadata/users/+/creds/web-search" {
  capabilities = ["read", "delete"]
}

path "secret/metadata/users/+/hosts/*" {
  capabilities = ["delete"]
}
