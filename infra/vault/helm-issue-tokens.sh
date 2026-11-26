#!/bin/sh
# Helm installs (#819, docs/architecture/adr/0002-per-service-vault-tokens.md): issue the three per-service
# Vault tokens and retire the tokens they replace, including an old token that all three services shared.
# The chart cannot do this itself: it creates no Vault token, and a hook Job would need a Vault admin token
# inside the cluster. An operator with a Vault token that may write policies, create tokens, revoke tokens
# (auth/token/revoke-orphan needs the sudo capability) and write magnet/*/vault runs this from a workstation
# (VAULT_ADDR and VAULT_TOKEN set):
#
#   helm-issue-tokens.sh issue
#       Writes the policies magnet-model-gateway, magnet-oauth-broker and magnet-egress-proxy
#       (infra/vault/policies/), creates one orphan token per service with only its own policy and stores it
#       at magnet/<svc>/vault, key token. It revokes nothing, so pods still running with the old token keep
#       working. Then let External Secrets sync (or force it) and restart the three services.
#   helm-issue-tokens.sh revoke-previous
#       Run only after the services run with the new tokens. Revokes the tokens the three entries held in
#       their older KV versions, and VAULT_OLD_SHARED_TOKEN when set (a shared token that was never stored in
#       those entries). Each is revoked alone (revoke-orphan): its child tokens, which may be the operator's
#       or another application's, stay valid and become orphans. A token that equals a current token or
#       VAULT_TOKEN is never revoked, and one that is already gone is skipped. A KV version that cannot be read
#       (deleted, destroyed) may hold a token that is still valid: it is reported, see below. Run it again after
#       a failed or partial run: it is safe to repeat.
#
# Token values are never printed. Env: VAULT_KV_MOUNT (secret), VAULT_SERVICES_TOKEN_TTL (2160h: digits and one
# unit s, m, h or d; no service renews its token, so this is your rotation interval), VAULT_POLICY_DIR,
# VAULT_OLD_SHARED_TOKEN (set it in the environment without echoing it, for example `read -r -s`; never write it
# in a command line). Token values go to vault on stdin only, never as arguments.
set -eu

mode="${1:-}"
case "$mode" in
  issue | revoke-previous) ;;
  *)
    echo "usage: helm-issue-tokens.sh issue | revoke-previous" >&2
    exit 2
    ;;
esac

: "${VAULT_ADDR:?VAULT_ADDR is required}"
: "${VAULT_TOKEN:?VAULT_TOKEN is required (an operator token, never one of the service tokens)}"
mount="${VAULT_KV_MOUNT:-secret}"
ttl="${VAULT_SERVICES_TOKEN_TTL:-2160h}"
policy_dir="${VAULT_POLICY_DIR:-$(dirname "$0")/policies}"
old_shared="${VAULT_OLD_SHARED_TOKEN:-}"
services="model-gateway oauth-broker egress-proxy"

# Everything is checked before the first Vault call, so a typo changes nothing.
if ! printf '%s' "$ttl" | grep -Eq '^[0-9]+[smhd]$'; then
  echo "helm-issue-tokens: VAULT_SERVICES_TOKEN_TTL='$ttl' must be digits and one unit s, m, h or d; nothing was changed." >&2
  exit 1
fi
if [ -n "$old_shared" ] && [ "$mode" != revoke-previous ]; then
  echo "helm-issue-tokens: VAULT_OLD_SHARED_TOKEN is only read by revoke-previous; nothing was changed." >&2
  exit 1
fi
for svc in $services; do
  if [ ! -s "$policy_dir/$svc.hcl" ]; then
    echo "helm-issue-tokens: policy file $policy_dir/$svc.hcl is missing; nothing was changed." >&2
    exit 1
  fi
done

if [ "$mode" = issue ]; then
  for svc in $services; do
    vault policy write "magnet-$svc" "$policy_dir/$svc.hcl" >/dev/null
  done
  for svc in $services; do
    token="$(vault token create -orphan -policy="magnet-$svc" -ttl="$ttl" -display-name="magnet-$svc" -field=token)"
    if [ -z "$token" ]; then
      echo "helm-issue-tokens: Vault returned no token for $svc" >&2
      exit 1
    fi
    # A token that was not stored is useless and must not stay valid.
    if ! printf '%s' "$token" | vault kv put -mount="$mount" "magnet/$svc/vault" token=- >/dev/null; then
      if printf '%s' "$token" | vault write auth/token/revoke-orphan token=- >/dev/null 2>&1; then
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault; it was revoked again." >&2
      else
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault and could not revoke it either: it is still valid. Find it with vault list auth/token/accessors (display name magnet-$svc) and revoke it with vault token revoke -mode=orphan -accessor <accessor>." >&2
      fi
      exit 1
    fi
    echo "helm-issue-tokens: issued the magnet-$svc token and stored it at magnet/$svc/vault"
  done
  echo "helm-issue-tokens: the previous tokens are still valid. Restart the three services, then run revoke-previous."
  exit 0
fi

# revoke-previous. The current tokens are collected first: none of them may be revoked.
current="$VAULT_TOKEN"
candidates=""
unreadable=0
for svc in $services; do
  now="$(vault kv get -mount="$mount" -field=token "magnet/$svc/vault" 2>/dev/null)" || now=""
  if [ -z "$now" ]; then
    echo "helm-issue-tokens: magnet/$svc/vault holds no token; run issue first. Nothing was revoked." >&2
    exit 1
  fi
  current="$current
$now"
done
for svc in $services; do
  meta="$(vault kv metadata get -mount="$mount" -format=json "magnet/$svc/vault" | tr -d ' \t\r\n')"
  version="$(printf '%s' "$meta" | sed -n 's/.*"current_version":\([0-9][0-9]*\).*/\1/p')"
  if [ -z "$version" ]; then
    echo "helm-issue-tokens: cannot read the version of magnet/$svc/vault. Nothing was revoked." >&2
    exit 1
  fi
  # Every older version, so two runs of `issue` in a row do not leave the first token behind. A version that
  # cannot be read (deleted, destroyed, or a read error) is counted and reported at the end: the token in it
  # may still be valid and this script cannot name it.
  v=1
  while [ "$v" -lt "$version" ]; do
    if prev="$(vault kv get -mount="$mount" -version="$v" -field=token "magnet/$svc/vault" 2>/dev/null)" && [ -n "$prev" ]; then
      candidates="$candidates
$prev"
    else
      unreadable=$((unreadable + 1))
      echo "helm-issue-tokens: WARNING: version $v of magnet/$svc/vault cannot be read (deleted, destroyed or an error); a token in it may still be valid. If it is only deleted: vault kv undelete -mount=$mount -versions=$v magnet/$svc/vault, then run revoke-previous again." >&2
    fi
    v=$((v + 1))
  done
done
[ -z "$old_shared" ] || candidates="$candidates
$old_shared"

revoked=0
seen=""
for candidate in $candidates; do
  case "
$seen
" in *"
$candidate
"*) continue ;; esac
  seen="$seen
$candidate"
  case "
$current
" in *"
$candidate
"*)
    echo "helm-issue-tokens: a previous token equals a current one (or the operator token); skipped"
    continue
    ;;
  esac
  if ! printf '%s' "$candidate" | vault write auth/token/lookup token=- >/dev/null 2>&1; then
    echo "helm-issue-tokens: a previous token is already gone; skipped"
    continue
  fi
  # revoke-orphan: only this token. A plain revoke would also revoke its child tokens.
  printf '%s' "$candidate" | vault write auth/token/revoke-orphan token=- >/dev/null
  revoked=$((revoked + 1))
done
echo "helm-issue-tokens: revoked $revoked previous token(s)"
if [ "$unreadable" -gt 0 ]; then
  echo "helm-issue-tokens: WARNING: $unreadable older KV version(s) could not be read; any token in them may still be valid (see above)." >&2
fi
