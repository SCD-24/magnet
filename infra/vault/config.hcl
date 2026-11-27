# DEV-ONLY Vault server config for docker-compose.yml. Not hardened; never use in production.
#
# File storage on the `vault-data` volume keeps secrets (e.g. users' provider API keys) across
# `docker compose down`/`up` and host restarts. Only `down -v` wipes them.
# The server runs as the non-root `vault` user; /vault/file is chowned to it by `vault-volume-init`.
# Two listeners (#819): 8210 serves TLS with a cert from the dev CA (issued by tls-init, mounted at
# /vault/tls) and is what every Compose service and one-shot uses, and what `pnpm dev:all` uses on the
# host-published port. 8200 stays plain HTTP only for the tofu smoke and goes away with it.
# (8210, not 8201: 8201 is Vault's default cluster port for the 8200 listener.)
ui = true
disable_mlock = true
api_addr = "http://vault:8200"

# Vault 2.x answers 403 on sys/generate-root and sys/rekey unless the caller sends a token, or the
# endpoint is listed here. vault-init makes its short-lived root token from the unseal key with
# `vault operator generate-root` (#1020) and has no token to send before that, so generate-root must
# stay reachable without one. It is still useless without the unseal key. rekey is NOT listed:
# nothing here uses it. Top level, outside any listener block (Vault 2.2.2 rejects it elsewhere).
enable_unauthenticated_access = ["generate-root"]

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
