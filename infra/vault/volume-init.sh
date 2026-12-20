#!/bin/sh
set -eu

dir="${VAULT_DATA_DIR:-/vault/file}"
owner="${VAULT_DATA_OWNER:-vault:vault}"
tls_dir="${VAULT_TLS_DIR:-/vault/tls}"

if [ ! -d "$dir" ]; then
  echo "vault-volume-init: $dir is not a directory" >&2
  exit 1
fi

chown -R "$owner" "$dir"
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
