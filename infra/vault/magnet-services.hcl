path "secret/data/users/*" {
  capabilities = ["create", "read", "update"]
}

path "secret/metadata/users/*" {
  capabilities = ["read", "list", "delete"]
}
