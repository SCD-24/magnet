ui = true
disable_mlock = true
api_addr = "https://vault:8210"

enable_unauthenticated_access = ["generate-root"]

default_lease_ttl = "87600h"
max_lease_ttl = "87600h"

storage "file" {
  path = "/vault/file"
}

listener "tcp" {
  address         = "0.0.0.0:8210"
  tls_cert_file   = "/vault/tls/tls.crt"
  tls_key_file    = "/vault/tls/tls.key"
  tls_min_version = "tls12"
}
