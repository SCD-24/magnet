#!/bin/sh
# DEV-ONLY: run a persistent (file-storage) Vault server and auto-unseal it.
#
# The one-shot `vault-init` service initialises Vault once and stores the single unseal key on the
# shared `vault-init-data` volume. This entrypoint re-unseals with that key whenever the server is
# sealed (every container restart), so provider keys stored in Vault survive compose restarts.
# Until the key file exists (first boot) the server just stays sealed and waits for vault-init.
set -u

# The in-container unseal talks to the TLS listener (#819), like the healthcheck: the dev CA from
# tls-init signed the cert for 127.0.0.1, so nothing crosses a plain-HTTP port any more.
export VAULT_ADDR="${VAULT_ADDR:-https://127.0.0.1:8210}"
export VAULT_CACERT="${VAULT_CACERT:-/vault/tls/ca.crt}"
config="${VAULT_CONFIG:-/vault/config/config.hcl}"
key_file="${VAULT_UNSEAL_KEY_FILE:-/vault/init/unseal-key}"
interval="${VAULT_UNSEAL_INTERVAL:-2}"

vault server -config="$config" &
server_pid=$!

unseal_loop() {
  while kill -0 "$server_pid" 2>/dev/null; do
    code=0
    vault status >/dev/null 2>&1 || code=$?
    # vault status exits 2 when sealed (or not yet initialised), 0 when unsealed, 1 when unreachable.
    # -r: running non-root, an install from before that change still has a root-only key file until
    # vault-init hands it over; skip quietly meanwhile instead of unsealing with an empty key.
    if [ "$code" -eq 2 ] && [ -s "$key_file" ] && [ -r "$key_file" ]; then
      # The key is read from the file, so it is not in the process list. `vault operator unseal` cannot do that
      # (with no argument it insists on a terminal, Vault 2.2.2); `vault write sys/unseal key=@file` is the same
      # API call and needs no token.
      vault write sys/unseal key=@"$key_file" >/dev/null 2>&1 || echo "vault: unseal with $key_file failed" >&2
    fi
    sleep "$interval"
  done
}

unseal_loop &
loop_pid=$!

stop() {
  kill -TERM "$server_pid" 2>/dev/null || true
}
trap stop TERM INT

status=0
wait "$server_pid" || status=$?
# A trapped signal interrupts the first wait; wait again for the real exit status.
if kill -0 "$server_pid" 2>/dev/null; then
  wait "$server_pid" || status=$?
fi
kill "$loop_pid" 2>/dev/null || true
exit "$status"
