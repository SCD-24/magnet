path "secret/data/users/+/creds/conn.*" {
  capabilities = ["create", "update"]
}

path "secret/data/users/+/oauth/conn.*" {
  capabilities = ["create", "read", "update"]
}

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
