# DEV-ONLY Vault server config for docker-compose.yml. Not hardened; never use in production.
#
# File storage on the `vault-data` volume keeps secrets (e.g. users' provider API keys) across
# `docker compose down`/`up` and host restarts. Only `down -v` wipes them.
# The server runs as the non-root `vault` user; /vault/file is chowned to it by `vault-volume-init`.
# Two listeners during the TLS migration (#819): 8210 serves TLS with a cert from the dev CA
# (issued by tls-init, mounted at /vault/tls); 8200 is still plain HTTP because the service clients
# have not moved yet. 8200 goes away once every client uses https://vault:8210 (see #819).
# (8210, not 8201: 8201 is Vault's default cluster port for the 8200 listener.)
ui = true
disable_mlock = true
api_addr = "http://vault:8200"

# Long leases so the dev-root token that vault-init creates does not expire after the 32d default.
default_lease_ttl = "87600h"
max_lease_ttl = "87600h"

storage "file" {
  path = "/vault/file"
}

listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = 1
}

listener "tcp" {
  address         = "0.0.0.0:8210"
  tls_cert_file   = "/vault/tls/tls.crt"
  tls_key_file    = "/vault/tls/tls.key"
  tls_min_version = "tls12"
}
