#!/bin/sh
# DEV-ONLY: idempotently prepare the persistent dev Vault (compose one-shot `vault-init`).
#
#   1. Initialise Vault (1 key share) if it is not initialised yet and save the unseal key on the
#      `vault-init-data` volume (read by infra/vault/entrypoint.sh). The initial root token is NOT
#      saved (#1020): it is used in memory for this run and revoked when the script exits. Later
#      runs get a short-lived root token from the unseal key (`vault operator generate-root`) and
#      revoke it on exit too, so no root token is on disk or valid between runs. An install from
#      before #1020 has a $VAULT_INIT_DIR/root-token file: it is used once, then revoked and deleted.
#      Limit: the unseal key still sits on the same volume, so anyone with root on the host can
#      generate a root token the same way. This keeps a copy of the volume's root-token file or
#      a leaked token from being a standing credential; it does not defend against host root.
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
#   that runs the server and must read it) with mode 0400.
#   6. Accessor ledger (#819): record the accessor (never the value) of each live token in
#      $VAULT_INIT_DIR/token-accessors/<svc> and revoke, by accessor, a token that an earlier run recorded and
#      that .env no longer names (a rotated VAULT_*_TOKEN). See the comment above `ledger_dir` for the checks.
# Safe to re-run: every step checks before it acts and existing secrets are never touched.
# The services token's lifetime is VAULT_SERVICES_TOKEN_TTL (default 87600h, the previous fixed value;
# digits and one unit s, m, h or d). It applies when the token is created: an existing, still valid
# token keeps its old lifetime. The services renew it at half the lease, so this is the renewal window; the
# hard ceiling is VAULT_SERVICES_TOKEN_MAX_TTL (default 87600h, `-explicit-max-ttl`, same format). Past the
# ceiling the token expires and is only recreated on the next `up` (the services must then be restarted).
# Talks to Vault over its TLS listener (#819): VAULT_ADDR defaults to https://vault:8210 and VAULT_CACERT to the
# dev CA copy at /vault/tls/ca.crt (Compose sets both).
# Overrides (tests): VAULT_UNSEAL_FILE_OWNER, VAULT_ADDR, VAULT_CACERT, VAULT_INIT_DIR, VAULT_POLICY_FILE,
# VAULT_POLICY_DIR, VAULT_INIT_TRIES, VAULT_INIT_SLEEP.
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
# Only an install from before #1020 has this file; it is revoked and removed below.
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
token_max_ttl="${VAULT_SERVICES_TOKEN_MAX_TTL:-87600h}"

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

# The root token of this run, if any. Revoked by the EXIT trap, so it is gone however the script ends.
root_token=""

# revoke_root: revoke this run's root token and remove the legacy root-token file. A failed revoke
# fails the script: a root token that stays valid is the thing this step exists to prevent.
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
# A signal (compose stop) must also end in the EXIT trap; plain sh does not run it for a killed script.
trap 'exit 143' HUP INT TERM

# new_root_token: print a fresh root token made from the unseal key (the documented
# `vault operator generate-root` flow, driven with -otp and stdin so nothing prompts). The unseal key
# goes in on stdin; the OTP and nonce are useless without the key. A half-done generation is cancelled first.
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
  # The key goes to disk first; the root token stays in memory and is revoked on exit.
  printf '%s\n' "$unseal_key" >"$key_file.tmp"
  mv "$key_file.tmp" "$key_file"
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
  # The key is read from the file, so it never shows up in the process list. `vault operator unseal` cannot do
  # that: with no argument it insists on a terminal and fails on piped stdin ("file descriptor 0 is not a
  # terminal", checked on Vault 2.2.2). `vault write sys/unseal key=@file` is the same API call and takes the
  # file (a trailing newline is fine); the endpoint needs no token.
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
  # Install from before #1020: use the stored token once; the EXIT trap revokes it and deletes the file.
  # A token that no longer works (revoked by hand) is replaced from the unseal key instead.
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

# A token is revoked below when it has more than its scoped policy. If .env sets one to the initial
# root token itself, that would revoke the token this script runs with and lock Vault.
for var in VAULT_DEV_ROOT_TOKEN VAULT_MODEL_GATEWAY_TOKEN VAULT_OAUTH_BROKER_TOKEN VAULT_EGRESS_PROXY_TOKEN; do
  eval "value=\${$var}"
  if [ "$value" = "$VAULT_TOKEN" ]; then
    echo "vault-init: $var equals the Vault initial root token." >&2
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
    vault token create -id="$1" -policy="$2" -orphan -ttl="$token_ttl" -explicit-max-ttl="$token_max_ttl" -display-name="$2" >/dev/null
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

# Accessor ledger (#819, security review comment 7223970459, item 3). Editing a VAULT_*_TOKEN in .env makes
# ensure_token create a token under the new id, and the old one stayed valid for its whole TTL. So each run
# records the accessor (never the token value) of every live service token in $dir/token-accessors/<svc>, one per
# line, and revokes the ones it recorded earlier that are no longer the current token of that service. It uses the
# same checks as infra/vault/helm-issue-tokens.sh before it revokes by accessor (which also revokes child tokens):
# the token must be an orphan, with exactly the policies default and magnet-<svc> and the display name
# token-magnet-<svc>. Vault's own "invalid accessor" answer means the token is already gone. A token that fails the
# checks is reported with its accessor and dropped from the ledger, never revoked. Any other failure leaves the
# accessor in the ledger (it is tried again on the next `up`) and prints a WARNING; it does not stop vault-init.
# A token created before this ledger existed is not in it: revoke that one by hand (docs/release-notes.md).
ledger_dir="$dir/token-accessors"

# accessor_of <id>: the accessor of the live token with this id; empty and failing when it cannot be read.
accessor_of() {
  ao_out="$(vault token lookup -format=json "$1" 2>/dev/null)" || return 1
  ao_acc="$(printf '%s' "$ao_out" | tr -d ' \t\r\n' | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
  [ -n "$ao_acc" ] || return 1
  printf '%s\n' "$ao_acc"
}

# Why a looked-up token may not be revoked by accessor; prints nothing and returns 0 when it may.
# $1 flattened lookup-accessor JSON, $2 svc.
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

# revoke_old <svc> <accessor>: succeeds when the token is gone or must not be revoked (reported), fails when a
# revoke may still be needed.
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

# reconcile_accessors <svc> <current accessor>: revoke what the ledger of <svc> names except the current token and
# the current token of any service, then write the ledger again (the current accessor and any that failed).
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

# Every live token first, so that nothing current is ever revoked; an unreadable one skips the whole step.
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
      # The shared token is retired (revoked by value above): there is no current accessor, but a shared token
      # that was rotated before it was retired may still be valid under an accessor an earlier run recorded.
      [ -s "$ledger_dir/services" ] || continue
      reconcile_accessors services ""
      continue
    fi
    reconcile_accessors "$svc" "$(accessor_of "${pair#*:}")"
  done
fi

echo "vault-init: vault is initialised, unsealed and ready"
