#!/bin/sh
# DEV-ONLY: idempotently prepare the persistent dev Vault (compose one-shot `vault-init`).
#
#   1. Initialise Vault (1 key share) if it is not initialised yet and save the unseal key and the
#      initial root token on the `vault-init-data` volume (read by infra/vault/entrypoint.sh).
#   2. Make sure Vault is unsealed.
#   3. Enable the KV v2 engine at `secret/` (where platform-api stores provider keys).
#   4. Write the `magnet-services` policy (infra/vault/magnet-services.hcl: only secret/*/users/*,
#      no sys/, auth/ or sudo) and make sure a token with the id $VAULT_DEV_ROOT_TOKEN and exactly
#      that policy exists, so services configured with that .env value keep working across
#      restarts. A token with that id that has any other policy (an install from before #819 has a
#      root-policy one) is revoked and recreated, so the fix also reaches existing installs.
#      DEPRECATED (#819): no service uses that shared token any more; it is kept for one release so
#      an install that still runs an older service image keeps working, then removed.
#      Retiring it is an explicit operator step (docs/release-notes.md): with
#      VAULT_REVOKE_SHARED_TOKEN=1 this step instead revokes the token (after step 5 has made sure
#      the per-service tokens exist) and records that in $VAULT_INIT_DIR/shared-token-revoked. From
#      then on the shared token is never created again, even if the variable is later unset.
#   5. Per-service tokens (#819, docs/architecture/adr/0002-per-service-vault-tokens.md): write the
#      policies magnet-model-gateway, magnet-oauth-broker and magnet-egress-proxy (infra/vault/policies/)
#      and make sure the tokens $VAULT_MODEL_GATEWAY_TOKEN, $VAULT_OAUTH_BROKER_TOKEN and
#      $VAULT_EGRESS_PROXY_TOKEN exist with exactly their own policy (plus default), with the same
#      revoke-and-recreate rule. The four token ids must all differ and none may be the root token.
#   Also hands the unseal key file to $VAULT_UNSEAL_FILE_OWNER (compose: the non-root `vault` user
#   that runs the server and must read it) with mode 0400. The root token file stays root-only.
# Safe to re-run: every step checks before it acts and existing secrets are never touched.
# The services token's lifetime is VAULT_SERVICES_TOKEN_TTL (default 87600h, the previous fixed value;
# digits and one unit s, m, h or d). It applies when the token is created: an existing, still valid
# token keeps its old lifetime, and the services do not renew it, so a short value means a token that
# expires and is only recreated on the next `up` (the services must then be restarted).
# Overrides (tests): VAULT_UNSEAL_FILE_OWNER, VAULT_ADDR, VAULT_INIT_DIR, VAULT_POLICY_FILE,
# VAULT_POLICY_DIR, VAULT_INIT_TRIES, VAULT_INIT_SLEEP.
set -eu

: "${VAULT_DEV_ROOT_TOKEN:?VAULT_DEV_ROOT_TOKEN is required}"
: "${VAULT_MODEL_GATEWAY_TOKEN:?VAULT_MODEL_GATEWAY_TOKEN is required}"
: "${VAULT_OAUTH_BROKER_TOKEN:?VAULT_OAUTH_BROKER_TOKEN is required}"
: "${VAULT_EGRESS_PROXY_TOKEN:?VAULT_EGRESS_PROXY_TOKEN is required}"
export VAULT_ADDR="${VAULT_ADDR:-http://vault:8200}"
dir="${VAULT_INIT_DIR:-/vault/init}"
tries="${VAULT_INIT_TRIES:-60}"
pause="${VAULT_INIT_SLEEP:-2}"
key_file="$dir/unseal-key"
token_file="$dir/root-token"
policy_file="${VAULT_POLICY_FILE:-/vault/magnet-services.hcl}"
policy_dir="${VAULT_POLICY_DIR:-/vault/policies}"
services="model-gateway oauth-broker egress-proxy"

# Checked first so nothing in Vault changes: a shared id would make two services share a token,
# and ensure_token below would revoke one service's token on every run to recreate the other's.
dupes="$(printf '%s\n' "$VAULT_DEV_ROOT_TOKEN" "$VAULT_MODEL_GATEWAY_TOKEN" "$VAULT_OAUTH_BROKER_TOKEN" \
  "$VAULT_EGRESS_PROXY_TOKEN" | sort | uniq -d)"
if [ -n "$dupes" ]; then
  echo "vault-init: VAULT_DEV_ROOT_TOKEN, VAULT_MODEL_GATEWAY_TOKEN, VAULT_OAUTH_BROKER_TOKEN and VAULT_EGRESS_PROXY_TOKEN must all differ; nothing was changed." >&2
  exit 1
fi
token_ttl="${VAULT_SERVICES_TOKEN_TTL:-87600h}"

# Checked first so a typo changes nothing in Vault: empty or 0 keeps the shared token, 1 revokes it.
revoke_shared="${VAULT_REVOKE_SHARED_TOKEN:-}"
case "$revoke_shared" in
  '' | 0 | 1) ;;
  *)
    echo "vault-init: VAULT_REVOKE_SHARED_TOKEN='$revoke_shared' must be empty, 0 or 1; nothing was changed." >&2
    exit 1
    ;;
esac

# Checked first so a typo changes nothing in Vault: a positive integer and one unit (s, m, h, d).
ttl_ok=0
case "$token_ttl" in
  *[smhd])
    ttl_digits="${token_ttl%?}"
    case "$ttl_digits" in
      '' | 0* | *[!0-9]*) ;;
      *) ttl_ok=1 ;;
    esac
    ;;
esac
if [ "$ttl_ok" -ne 1 ]; then
  echo "vault-init: VAULT_SERVICES_TOKEN_TTL='$token_ttl' is not a duration like 24h, 30d or 90m; nothing was changed." >&2
  exit 1
fi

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

# The server runs as a non-root user and reads the unseal key to auto-unseal; an install from before
# that change has a root-only key file, so this also runs on every re-run. The root token is not
# handed over: the server never needs it.
if [ -n "${VAULT_UNSEAL_FILE_OWNER:-}" ]; then
  chown "$VAULT_UNSEAL_FILE_OWNER" "$key_file"
  chmod 0400 "$key_file"
  # The server must be able to traverse the directory; the root token inside stays 0600 root.
  chmod 0711 "$dir"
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

# A token is revoked below when it has more than its scoped policy. If .env sets one to the initial
# root token itself, that would revoke the token this script runs with and lock Vault.
for var in VAULT_DEV_ROOT_TOKEN VAULT_MODEL_GATEWAY_TOKEN VAULT_OAUTH_BROKER_TOKEN VAULT_EGRESS_PROXY_TOKEN; do
  eval "value=\${$var}"
  if [ "$value" = "$VAULT_TOKEN" ]; then
    echo "vault-init: $var equals the Vault initial root token ($token_file)." >&2
    echo "vault-init: set $var in .env to a different random string; nothing was changed." >&2
    exit 1
  fi
done

# Every policy file is checked before any policy or token is written.
if [ ! -s "$policy_file" ]; then
  echo "vault-init: policy file $policy_file is missing" >&2
  exit 1
fi
for svc in $services; do
  if [ ! -s "$policy_dir/$svc.hcl" ]; then
    echo "vault-init: policy file $policy_dir/$svc.hcl is missing" >&2
    exit 1
  fi
done
vault policy write magnet-services "$policy_file" >/dev/null
for svc in $services; do
  vault policy write "magnet-$svc" "$policy_dir/$svc.hcl" >/dev/null
done

# token_is_scoped <id> <policy>: true when the token exists and its policies and identity policies
# are only default and <policy>. An unreadable lookup or an empty policy list counts as "not scoped",
# so it fails closed.
token_is_scoped() {
  out="$(vault token lookup -format=json "$1" 2>/dev/null)" || return 1
  flat="$(printf '%s' "$out" | tr -d ' \t\r\n')"
  list="$(printf '%s' "$flat" | sed -n 's/.*"policies":\[\([^]]*\)\].*/\1/p')"
  [ -n "$list" ] || return 1
  idlist="$(printf '%s' "$flat" | sed -n 's/.*"identity_policies":\[\([^]]*\)\].*/\1/p')"
  extra="$(printf '%s,%s\n' "$list" "$idlist" | tr ',' '\n' | grep -v -e '^$' -e '^"default"$' -e "^\"$2\"\$" || true)"
  [ -z "$extra" ]
}

# ensure_token <id> <policy>: a token with this id and only this policy (plus default) exists after.
ensure_token() {
  if vault token lookup "$1" >/dev/null 2>&1 && ! token_is_scoped "$1" "$2"; then
    echo "vault-init: revoking the $2 token: it has more than the $2 policy"
    vault token revoke "$1" >/dev/null
  fi
  if ! vault token lookup "$1" >/dev/null 2>&1; then
    echo "vault-init: creating the $2 token with the $2 policy"
    vault token create -id="$1" -policy="$2" -orphan -ttl="$token_ttl" -display-name="$2" >/dev/null
  fi
}

revoked_marker="$dir/shared-token-revoked"
retire_shared=0
if [ "$revoke_shared" = 1 ] || [ -e "$revoked_marker" ]; then retire_shared=1; fi

# Deprecated shared token (no service uses it any more), kept unless the operator retires it.
if [ "$retire_shared" -eq 0 ]; then
  ensure_token "$VAULT_DEV_ROOT_TOKEN" magnet-services
fi
ensure_token "$VAULT_MODEL_GATEWAY_TOKEN" magnet-model-gateway
ensure_token "$VAULT_OAUTH_BROKER_TOKEN" magnet-oauth-broker
ensure_token "$VAULT_EGRESS_PROXY_TOKEN" magnet-egress-proxy

# Retiring the shared token (VAULT_REVOKE_SHARED_TOKEN=1) runs only after the three tokens above
# exist. Once retired it stays retired: the marker on the vault-init-data volume stops it being
# recreated even if the variable is unset later.
if [ "$retire_shared" -eq 1 ]; then
  if vault token lookup "$VAULT_DEV_ROOT_TOKEN" >/dev/null 2>&1; then
    echo "vault-init: revoking the deprecated shared magnet-services token (VAULT_DEV_ROOT_TOKEN)"
    vault token revoke "$VAULT_DEV_ROOT_TOKEN" >/dev/null
  fi
  if [ ! -e "$revoked_marker" ]; then
    : >"$revoked_marker"
    echo "vault-init: the shared token is retired; it will not be created again"
  fi
fi

echo "vault-init: vault is initialised, unsealed and ready"
