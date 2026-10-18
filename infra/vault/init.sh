#!/bin/sh
# DEV-ONLY: idempotently prepare the persistent dev Vault (compose one-shot `vault-init`).
#
#   1. Initialise Vault (1 key share) if it is not initialised yet and save the unseal key and the
#      initial root token on the `vault-init-data` volume (read by infra/vault/entrypoint.sh).
#   2. Make sure Vault is unsealed.
#   3. Enable the KV v2 engine at `secret/` (where platform-api stores provider keys).
#   4. Make sure a root-policy token with the id $VAULT_DEV_ROOT_TOKEN exists, so services
#      configured with that .env value keep working across restarts.
# Safe to re-run: every step checks before it acts and existing secrets are never touched.
# Overrides (tests): VAULT_ADDR, VAULT_INIT_DIR, VAULT_INIT_TRIES, VAULT_INIT_SLEEP.
set -eu

: "${VAULT_DEV_ROOT_TOKEN:?VAULT_DEV_ROOT_TOKEN is required}"
export VAULT_ADDR="${VAULT_ADDR:-http://vault:8200}"
dir="${VAULT_INIT_DIR:-/vault/init}"
tries="${VAULT_INIT_TRIES:-60}"
pause="${VAULT_INIT_SLEEP:-2}"
key_file="$dir/unseal-key"
token_file="$dir/root-token"

# `vault status` exits 0 (unsealed), 2 (sealed or uninitialised) or 1 (unreachable).
status_code() {
  code=0
  vault status >/dev/null 2>&1 || code=$?
  echo "$code"
}

attempt=0
while [ "$(status_code)" -eq 1 ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge "$tries" ]; then
    echo "vault-init: vault at $VAULT_ADDR did not become reachable" >&2
    exit 1
  fi
  sleep "$pause"
done

if vault status -format=json 2>/dev/null | grep -q '"initialized": *true'; then
  if [ ! -s "$key_file" ] || [ ! -s "$token_file" ]; then
    echo "vault-init: Vault is initialised but $key_file / $token_file are missing." >&2
    echo "vault-init: the vault-init-data volume was lost; run 'docker compose down -v' to reset the dev Vault." >&2
    exit 1
  fi
else
  echo "vault-init: initialising Vault"
  umask 077
  mkdir -p "$dir"
  out="$(vault operator init -key-shares=1 -key-threshold=1)"
  unseal_key="$(printf '%s\n' "$out" | sed -n 's/^Unseal Key 1: *//p')"
  root_token="$(printf '%s\n' "$out" | sed -n 's/^Initial Root Token: *//p')"
  if [ -z "$unseal_key" ] || [ -z "$root_token" ]; then
    echo "vault-init: could not read the unseal key or root token from 'vault operator init'" >&2
    exit 1
  fi
  printf '%s\n' "$unseal_key" >"$key_file.tmp"
  printf '%s\n' "$root_token" >"$token_file.tmp"
  mv "$key_file.tmp" "$key_file"
  mv "$token_file.tmp" "$token_file"
fi

if [ "$(status_code)" -eq 2 ]; then
  vault operator unseal "$(cat "$key_file")" >/dev/null
fi

attempt=0
while [ "$(status_code)" -ne 0 ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge "$tries" ]; then
    echo "vault-init: vault did not unseal" >&2
    exit 1
  fi
  sleep "$pause"
done

VAULT_TOKEN="$(cat "$token_file")"
export VAULT_TOKEN

if ! vault secrets list -format=json | grep -q '"secret/"'; then
  echo "vault-init: enabling KV v2 at secret/"
  vault secrets enable -path=secret -version=2 kv >/dev/null
fi

if ! vault token lookup "$VAULT_DEV_ROOT_TOKEN" >/dev/null 2>&1; then
  echo "vault-init: creating the dev root token"
  vault token create -id="$VAULT_DEV_ROOT_TOKEN" -policy=root -orphan -ttl=87600h \
    -display-name=dev-root >/dev/null
fi

echo "vault-init: vault is initialised, unsealed and ready"
