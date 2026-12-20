path "secret/metadata/users/+/" {
  capabilities = ["list"]
}

path "secret/metadata/users/+/*" {
  capabilities = ["list", "delete"]
}
