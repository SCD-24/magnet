#!/bin/sh
# One-shot (compose `vault-volume-init`, runs as root before `vault`): hand the Vault file-storage
# volume to the non-root user the `vault` service runs as. Volumes created while Vault ran as root
# (before #819) hold root-owned files, which the non-root server cannot read or write; this
# migrates them in place. Safe on every `up`: chown to the same owner changes nothing, and no file
# content is read or rewritten.
# Also hands Vault's TLS material (issued by tls-init from the dev CA, #819) to the same user:
# tls-init runs as root and cannot resolve the Vault image's `vault` user, and the non-root server
# must read its key. The key is made 0400, the cert and CA copy 0444.
# Overrides: VAULT_DATA_DIR (default /vault/file), VAULT_DATA_OWNER (default vault:vault, the user
# and group of the hashicorp/vault image; the same image runs this script, so the names resolve),
# VAULT_TLS_DIR (default /vault/tls; skipped when absent, e.g. a Compose file without the mount).
set -eu

dir="${VAULT_DATA_DIR:-/vault/file}"
owner="${VAULT_DATA_OWNER:-vault:vault}"
tls_dir="${VAULT_TLS_DIR:-/vault/tls}"

if [ ! -d "$dir" ]; then
  echo "vault-volume-init: $dir is not a directory" >&2
  exit 1
fi

chown -R "$owner" "$dir"
# Only the Vault user may read the storage (it holds the encrypted data and the barrier keyring).
chmod 0700 "$dir"
echo "vault-volume-init: $dir is owned by $owner"

if [ -d "$tls_dir" ]; then
  for f in tls.key tls.crt ca.crt; do
    if [ ! -s "$tls_dir/$f" ]; then
      echo "vault-volume-init: $tls_dir/$f is missing; tls-init should have created it" >&2
      exit 1
    fi
  done
  chown -R "$owner" "$tls_dir"
  chmod 0700 "$tls_dir"
  chmod 0400 "$tls_dir/tls.key"
  chmod 0444 "$tls_dir/tls.crt" "$tls_dir/ca.crt"
  echo "vault-volume-init: $tls_dir is owned by $owner"
fi
