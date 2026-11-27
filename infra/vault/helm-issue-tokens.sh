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
#       VAULT_TOKEN is never revoked, and one that Vault reports as gone ("bad token", not "permission denied") is skipped. A token whose
#       lookup fails for any other reason (permission, network) is not skipped: it is counted, reported and the
#       run exits 1. A KV version that cannot be read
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
    created="$(vault token create -orphan -policy="magnet-$svc" -ttl="$ttl" -display-name="magnet-$svc" -format=json | tr -d ' \t\r\n')"
    token="$(printf '%s' "$created" | sed -n 's/.*"client_token":"\([^"]*\)".*/\1/p')"
    accessor="$(printf '%s' "$created" | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
    created=""
    if [ -z "$token" ]; then
      echo "helm-issue-tokens: Vault returned no token for $svc" >&2
      exit 1
    fi
    # A token that was not stored is useless and must not stay valid.
    if ! printf '%s' "$token" | vault kv put -mount="$mount" "magnet/$svc/vault" token=- >/dev/null; then
      if printf '%s' "$token" | vault write auth/token/revoke-orphan token=- >/dev/null 2>&1; then
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault; it was revoked again." >&2
      else
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault and could not revoke it either: it is still valid. Revoke it with: vault token revoke -accessor ${accessor:-<accessor: find the one with display name token-magnet-$svc in vault list auth/token/accessors>} (this revokes the token's whole tree, which is safe here: it is an orphan with no children)" >&2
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
lookup_failed=0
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
  # Only Vault's own "bad token" answer means the token is gone. Any other failure (a 403 because the operator
  # lacks update on auth/token/lookup, a network error) says nothing about the token: it may still be valid, so
  # it is counted and reported, never skipped as gone. "permission denied" (with or without "invalid token") is
  # the answer for an expired or revoked OPERATOR token, so it is never read as "gone" either; the operator
  # token is also checked after the loop. Vault's text is not echoed (it could carry the token).
  if lookup_err="$(printf '%s' "$candidate" | vault write auth/token/lookup token=- 2>&1 >/dev/null)"; then
    :
  elif printf '%s' "$lookup_err" | grep -Eqi 'bad token' && ! printf '%s' "$lookup_err" | grep -Eqi 'permission denied'; then
    echo "helm-issue-tokens: a previous token is already gone; skipped"
    continue
  else
    lookup_failed=$((lookup_failed + 1))
    echo "helm-issue-tokens: WARNING: could not look up a previous token (a permission or network error, which does not mean the token is gone); it may still be valid and was not revoked." >&2
    continue
  fi
  # revoke-orphan: only this token. A plain revoke would also revoke its child tokens.
  printf '%s' "$candidate" | vault write auth/token/revoke-orphan token=- >/dev/null
  revoked=$((revoked + 1))
done
echo "helm-issue-tokens: revoked $revoked previous token(s)"
# An operator token that expired or was revoked during the run makes every later lookup fail like a dead
# previous token. Check it, so such a run never ends as a success.
if ! vault token lookup -self >/dev/null 2>&1; then
  echo "helm-issue-tokens: VAULT_TOKEN (the operator token) is no longer valid, so the lookups above prove nothing. Log in again and run revoke-previous again." >&2
  exit 1
fi
if [ "$unreadable" -gt 0 ]; then
  echo "helm-issue-tokens: WARNING: $unreadable older KV version(s) could not be read; any token in them may still be valid (see above)." >&2
fi
if [ "$lookup_failed" -gt 0 ]; then
  echo "helm-issue-tokens: $lookup_failed previous token(s) could not be looked up and were not revoked. Check that VAULT_TOKEN may update auth/token/lookup and that Vault is reachable, then run revoke-previous again." >&2
  exit 1
fi
