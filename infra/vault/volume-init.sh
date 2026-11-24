#!/bin/sh
# One-shot (compose `vault-volume-init`, runs as root before `vault`): hand the Vault file-storage
# volume to the non-root user the `vault` service runs as. Volumes created while Vault ran as root
# (before #819) hold root-owned files, which the non-root server cannot read or write; this
# migrates them in place. Safe on every `up`: chown to the same owner changes nothing, and no file
# content is read or rewritten.
# Overrides: VAULT_DATA_DIR (default /vault/file), VAULT_DATA_OWNER (default vault:vault, the user
# and group of the hashicorp/vault image; the same image runs this script, so the names resolve).
set -eu

dir="${VAULT_DATA_DIR:-/vault/file}"
owner="${VAULT_DATA_OWNER:-vault:vault}"

if [ ! -d "$dir" ]; then
  echo "vault-volume-init: $dir is not a directory" >&2
  exit 1
fi

chown -R "$owner" "$dir"
# Only the Vault user may read the storage (it holds the encrypted data and the barrier keyring).
chmod 0700 "$dir"
echo "vault-volume-init: $dir is owned by $owner"
