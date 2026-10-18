# DEV-ONLY Vault server config for docker-compose.yml. Not hardened; never use in production.
#
# File storage on the `vault-data` volume keeps secrets (e.g. users' provider API keys) across
# `docker compose down`/`up` and host restarts. Only `down -v` wipes them.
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
