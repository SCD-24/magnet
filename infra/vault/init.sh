#!/bin/sh
set -eu

: "${VAULT_DEV_ROOT_TOKEN:?VAULT_DEV_ROOT_TOKEN is required}"
: "${VAULT_MODEL_GATEWAY_TOKEN:?VAULT_MODEL_GATEWAY_TOKEN is required}"
: "${VAULT_OAUTH_BROKER_TOKEN:?VAULT_OAUTH_BROKER_TOKEN is required}"
: "${VAULT_EGRESS_PROXY_TOKEN:?VAULT_EGRESS_PROXY_TOKEN is required}"
export VAULT_ADDR="${VAULT_ADDR:-https://vault:8210}"
export VAULT_CACERT="${VAULT_CACERT:-/vault/tls/ca.crt}"
dir="${VAULT_INIT_DIR:-/vault/init}"
tries="${VAULT_INIT_TRIES:-60}"
pause="${VAULT_INIT_SLEEP:-2}"
key_file="$dir/unseal-key"
token_file="$dir/root-token"
policy_file="${VAULT_POLICY_FILE:-/vault/magnet-services.hcl}"
policy_dir="${VAULT_POLICY_DIR:-/vault/policies}"
services="model-gateway oauth-broker egress-proxy"

dupes="$(printf '%s\n' "$VAULT_DEV_ROOT_TOKEN" "$VAULT_MODEL_GATEWAY_TOKEN" "$VAULT_OAUTH_BROKER_TOKEN" \
  "$VAULT_EGRESS_PROXY_TOKEN" | sort | uniq -d)"
if [ -n "$dupes" ]; then
  echo "vault-init: VAULT_DEV_ROOT_TOKEN, VAULT_MODEL_GATEWAY_TOKEN, VAULT_OAUTH_BROKER_TOKEN and VAULT_EGRESS_PROXY_TOKEN must all differ; nothing was changed." >&2
  exit 1
fi
token_ttl="${VAULT_SERVICES_TOKEN_TTL:-87600h}"
token_max_ttl="${VAULT_SERVICES_TOKEN_MAX_TTL:-87600h}"

revoke_shared="${VAULT_REVOKE_SHARED_TOKEN:-}"
case "$revoke_shared" in
  '' | 0 | 1) ;;
  *)
    echo "vault-init: VAULT_REVOKE_SHARED_TOKEN='$revoke_shared' must be empty, 0 or 1; nothing was changed." >&2
    exit 1
    ;;
esac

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
max_ttl_ok=0
case "$token_max_ttl" in
  *[smhd])
    max_digits="${token_max_ttl%?}"
    case "$max_digits" in
      '' | 0* | *[!0-9]*) ;;
      *) max_ttl_ok=1 ;;
    esac
    ;;
esac
if [ "$max_ttl_ok" -ne 1 ]; then
  echo "vault-init: VAULT_SERVICES_TOKEN_MAX_TTL='$token_max_ttl' is not a duration like 24h, 30d or 90m; nothing was changed." >&2
  exit 1
fi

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

root_token=""

revoke_root() {
  rc=$?
  trap - EXIT
  if [ -n "$root_token" ]; then
    if VAULT_TOKEN="$root_token" vault token revoke -self >/dev/null 2>&1; then
      rm -f "$token_file"
    else
      echo "vault-init: could not revoke the root token used by this run; revoke it by hand" >&2
      [ "$rc" -ne 0 ] || rc=1
    fi
  fi
  exit "$rc"
}
trap revoke_root EXIT
trap 'exit 143' HUP INT TERM

new_root_token() {
  vault operator generate-root -cancel >/dev/null 2>&1 || true
  otp="$(vault operator generate-root -generate-otp)" || return 1
  start="$(vault operator generate-root -init -otp="$otp" -format=json)" || return 1
  nonce="$(printf '%s' "$start" | tr -d ' \t\r\n' | sed -n 's/.*"nonce":"\([^"]*\)".*/\1/p')"
  [ -n "$nonce" ] || return 1
  done_json="$(vault operator generate-root -nonce="$nonce" -format=json - <"$key_file")" || return 1
  encoded="$(printf '%s' "$done_json" | tr -d ' \t\r\n' | sed -n 's/.*"encoded_token":"\([^"]*\)".*/\1/p')"
  [ -n "$encoded" ] || return 1
  printf '%s\n' "$encoded" | vault operator generate-root -decode=- -otp="$otp"
}

if vault status -format=json 2>/dev/null | grep -q '"initialized": *true'; then
  if [ ! -s "$key_file" ]; then
    echo "vault-init: Vault is initialised but $key_file is missing." >&2
    echo "vault-init: do NOT run 'docker compose down -v' on a server with data: it deletes the database too." >&2
    echo "vault-init: restore the vault-init-data volume from a backup (deploy/proxy/README.md, 'The Vault unseal key', 'Losing it')." >&2
    echo "vault-init: on a throw-away development stack only, 'docker compose down -v' resets everything." >&2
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
  mv "$key_file.tmp" "$key_file"
fi

if [ -n "${VAULT_UNSEAL_FILE_OWNER:-}" ]; then
  chown "$VAULT_UNSEAL_FILE_OWNER" "$key_file"
  chmod 0400 "$key_file"
  chmod 0711 "$dir"
fi

if [ "$(status_code)" -eq 2 ]; then
  vault write sys/unseal key=@"$key_file" >/dev/null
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

if [ -z "$root_token" ] && [ -s "$token_file" ]; then
  root_token="$(cat "$token_file")"
  if ! VAULT_TOKEN="$root_token" vault token lookup >/dev/null 2>&1; then
    echo "vault-init: the stored root token no longer works; deleting it"
    rm -f "$token_file"
    root_token=""
  fi
fi
if [ -z "$root_token" ]; then
  echo "vault-init: making a short-lived root token from the unseal key"
  root_token="$(new_root_token)" || root_token=""
  if [ -z "$root_token" ]; then
    echo "vault-init: could not generate a root token from $key_file" >&2
    exit 1
  fi
fi
VAULT_TOKEN="$root_token"
export VAULT_TOKEN

if ! vault secrets list -format=json | grep -q '"secret/"'; then
  echo "vault-init: enabling KV v2 at secret/"
  vault secrets enable -path=secret -version=2 kv >/dev/null
fi

for var in VAULT_DEV_ROOT_TOKEN VAULT_MODEL_GATEWAY_TOKEN VAULT_OAUTH_BROKER_TOKEN VAULT_EGRESS_PROXY_TOKEN; do
  eval "value=\${$var}"
  if [ "$value" = "$VAULT_TOKEN" ]; then
    echo "vault-init: $var equals the Vault initial root token." >&2
    echo "vault-init: set $var in .env to a different random string; nothing was changed." >&2
    exit 1
  fi
done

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

token_is_scoped() {
  out="$(vault token lookup -format=json "$1" 2>/dev/null)" || return 1
  flat="$(printf '%s' "$out" | tr -d ' \t\r\n')"
  list="$(printf '%s' "$flat" | sed -n 's/.*"policies":\[\([^]]*\)\].*/\1/p')"
  [ -n "$list" ] || return 1
  idlist="$(printf '%s' "$flat" | sed -n 's/.*"identity_policies":\[\([^]]*\)\].*/\1/p')"
  extra="$(printf '%s,%s\n' "$list" "$idlist" | tr ',' '\n' | grep -v -e '^$' -e '^"default"$' -e "^\"$2\"\$" || true)"
  [ -z "$extra" ]
}

ensure_token() {
  if vault token lookup "$1" >/dev/null 2>&1 && ! token_is_scoped "$1" "$2"; then
    echo "vault-init: revoking the $2 token: it has more than the $2 policy"
    vault token revoke "$1" >/dev/null
  fi
  if ! vault token lookup "$1" >/dev/null 2>&1; then
    echo "vault-init: creating the $2 token with the $2 policy"
    vault token create -id="$1" -policy="$2" -orphan -ttl="$token_ttl" -explicit-max-ttl="$token_max_ttl" -display-name="$2" >/dev/null
  fi
}

revoked_marker="$dir/shared-token-revoked"
retire_shared=0
if [ "$revoke_shared" = 1 ] || [ -e "$revoked_marker" ]; then retire_shared=1; fi

if [ "$retire_shared" -eq 0 ]; then
  ensure_token "$VAULT_DEV_ROOT_TOKEN" magnet-services
fi
ensure_token "$VAULT_MODEL_GATEWAY_TOKEN" magnet-model-gateway
ensure_token "$VAULT_OAUTH_BROKER_TOKEN" magnet-oauth-broker
ensure_token "$VAULT_EGRESS_PROXY_TOKEN" magnet-egress-proxy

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

ledger_dir="$dir/token-accessors"

accessor_of() {
  ao_out="$(vault token lookup -format=json "$1" 2>/dev/null)" || return 1
  ao_acc="$(printf '%s' "$ao_out" | tr -d ' \t\r\n' | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
  [ -n "$ao_acc" ] || return 1
  printf '%s\n' "$ao_acc"
}

unsafe_reason() {
  ur_orphan="$(printf '%s' "$1" | sed -n 's/.*"orphan":\([a-z]*\).*/\1/p')"
  ur_pols="$(printf '%s' "$1" | sed -n 's/.*"policies":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' '\n' | sort | tr '\n' ' ')"
  ur_name="$(printf '%s' "$1" | sed -n 's/.*"display_name":"\([^"]*\)".*/\1/p')"
  if [ "$ur_orphan" != true ]; then
    echo "it is not an orphan, so revoking it would also revoke its child tokens"
    return 1
  fi
  if [ "$ur_pols|$ur_name" != "default magnet-$2 |token-magnet-$2" ]; then
    echo "its policies are not exactly default and magnet-$2, or its display name is not token-magnet-$2"
    return 1
  fi
  return 0
}

revoke_old() {
  ro_info="$(vault write -format=json auth/token/lookup-accessor accessor="$2" 2>&1)" || {
    if printf '%s' "$ro_info" | grep -Eqi 'invalid accessor' && ! printf '%s' "$ro_info" | grep -Eqi 'permission denied'; then
      echo "vault-init: a previous $1 token (accessor $2) is already gone"
      return 0
    fi
    echo "vault-init: WARNING: could not look up the previous $1 token with accessor $2; it may still be valid. It stays in $ledger_dir/$1 and is tried again on the next run." >&2
    return 1
  }
  ro_flat="$(printf '%s' "$ro_info" | tr -d ' \t\r\n')"
  if ! ro_why="$(unsafe_reason "$ro_flat" "$1")"; then
    echo "vault-init: WARNING: the previous $1 token with accessor $2 was NOT revoked: $ro_why. Check it yourself: vault token lookup -accessor $2" >&2
    return 0
  fi
  if vault write auth/token/revoke-accessor accessor="$2" >/dev/null 2>&1; then
    echo "vault-init: revoked the previous $1 token (accessor $2)"
    return 0
  fi
  echo "vault-init: WARNING: could not revoke the previous $1 token with accessor $2; it may still be valid. It stays in $ledger_dir/$1 and is tried again on the next run." >&2
  return 1
}

reconcile_accessors() {
  ra_svc="$1"
  ra_cur="$2"
  ra_file="$ledger_dir/$ra_svc"
  ra_keep="$ra_cur"
  ra_old=""
  [ ! -s "$ra_file" ] || ra_old="$(cat "$ra_file")"
  for ra_acc in $ra_old; do
    [ "$ra_acc" != "$ra_cur" ] || continue
    case "$ra_acc" in
      *[!A-Za-z0-9._-]*)
        echo "vault-init: WARNING: ignoring a malformed line in $ra_file" >&2
        continue
        ;;
    esac
    case "
$all_current
" in *"
$ra_acc
"*) continue ;; esac
    if ! revoke_old "$ra_svc" "$ra_acc"; then
      ra_keep="$ra_keep
$ra_acc"
    fi
  done
  (
    umask 077
    mkdir -p "$ledger_dir"
    printf '%s\n' "$ra_keep" | grep -v '^$' >"$ra_file.tmp" || true
    mv "$ra_file.tmp" "$ra_file"
  ) || {
    echo "vault-init: WARNING: could not write $ra_file: a later rotation of the $ra_svc token will not be revoked automatically" >&2
    return 0
  }
}

all_current=""
ledger_ok=1
for pair in model-gateway:"$VAULT_MODEL_GATEWAY_TOKEN" oauth-broker:"$VAULT_OAUTH_BROKER_TOKEN" \
  egress-proxy:"$VAULT_EGRESS_PROXY_TOKEN" services:"$VAULT_DEV_ROOT_TOKEN"; do
  svc="${pair%%:*}"
  [ "$svc" != services ] || [ "$retire_shared" -eq 0 ] || continue
  if acc="$(accessor_of "${pair#*:}")"; then
    all_current="$all_current
$acc"
  else
    ledger_ok=0
    echo "vault-init: WARNING: could not read the accessor of the $svc token, so previous tokens are not revoked in this run" >&2
  fi
done
if [ "$ledger_ok" -eq 1 ]; then
  for pair in model-gateway:"$VAULT_MODEL_GATEWAY_TOKEN" oauth-broker:"$VAULT_OAUTH_BROKER_TOKEN" \
    egress-proxy:"$VAULT_EGRESS_PROXY_TOKEN" services:"$VAULT_DEV_ROOT_TOKEN"; do
    svc="${pair%%:*}"
    if [ "$svc" = services ] && [ "$retire_shared" -eq 1 ]; then
      [ -s "$ledger_dir/services" ] || continue
      reconcile_accessors services ""
      continue
    fi
    reconcile_accessors "$svc" "$(accessor_of "${pair#*:}")"
  done
fi

echo "vault-init: vault is initialised, unsealed and ready"
