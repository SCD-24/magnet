#!/bin/sh
# Helm installs (#819, docs/architecture/adr/0002-per-service-vault-tokens.md): issue the three per-service
# Vault tokens and retire the tokens they replace, including an old token that all three services shared.
# The chart cannot do this itself: it creates no Vault token, and a hook Job would need a Vault admin token
# inside the cluster. An operator with a Vault token that may write policies, create tokens, look up and revoke
# tokens by accessor and write magnet/*/vault and magnet-ops/vault-accessors/* runs this from a workstation
# (VAULT_ADDR and VAULT_TOKEN set):
#
#   helm-issue-tokens.sh issue
#       Writes the policies magnet-model-gateway, magnet-oauth-broker and magnet-egress-proxy
#       (infra/vault/policies/), creates one orphan token per service with only its own policy and stores it
#       at magnet/<svc>/vault, keys token and accessor, in one write. It also appends the accessor to the ledger
#       magnet-ops/vault-accessors/<svc> (key pending, one accessor per line). The ledger sits outside
#       magnet/*, so External Secrets cannot read it, and it survives a deleted, destroyed or pruned KV version.
#       It revokes nothing, so pods still running with the old token keep working. Then let External Secrets
#       sync (or force it) and restart the three services.
#   helm-issue-tokens.sh revoke-previous
#       Run only after the services run with the new tokens. Builds a keep set (the three current tokens and
#       VAULT_TOKEN, by accessor) and a candidate set: the accessors in the older KV versions, in the ledger,
#       and the accessor of VAULT_OLD_SHARED_TOKEN when set (a shared token that was never stored in those
#       entries). A token that has no stored accessor (stored before this script recorded them) is turned into
#       one with a lookup. Each candidate outside the keep set is looked up by accessor and is revoked only
#       when it is an orphan with exactly the policies default and magnet-<svc> (magnet-services for the old
#       shared token) and the display name token-magnet-<svc>: such a token cannot have child tokens, which a
#       revoke by accessor would also revoke. Any other token is reported with its accessor and left alone. An
#       accessor Vault calls invalid is already gone. A lookup or revoke that fails for any other reason
#       (permission, network) leaves the token and its ledger entry in place, is reported and the run exits 1.
#       A KV version that cannot be read (deleted, destroyed) may hold a token that is still valid: it is
#       reported, see below. Run it again after a failed or partial run: it is safe to repeat.
#
# Token values are never printed. Env: VAULT_KV_MOUNT (secret), VAULT_SERVICES_TOKEN_TTL (2160h: digits and one
# unit s, m, h or d; the services renew their token at half the lease, so this is the renewal window),
# VAULT_SERVICES_TOKEN_MAX_TTL (same format, default: the TTL; the hard ceiling, `-explicit-max-ttl`, and your
# rotation interval: renewal never takes a token past it), VAULT_POLICY_DIR,
# VAULT_OLD_SHARED_TOKEN (set it in the environment without echoing it, for example `read -r -s`; never write it
# in a command line). Token values and the JSON of token create and lookup stay in shell variables; token
# values go to vault on stdin only, never as arguments. Accessors may be printed and passed as arguments.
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
max_ttl="${VAULT_SERVICES_TOKEN_MAX_TTL:-$ttl}"
policy_dir="${VAULT_POLICY_DIR:-$(dirname "$0")/policies}"
old_shared="${VAULT_OLD_SHARED_TOKEN:-}"
services="model-gateway oauth-broker egress-proxy"
ledger_prefix="magnet-ops/vault-accessors"

# Everything is checked before the first Vault call, so a typo changes nothing.
if ! printf '%s' "$ttl" | grep -Eq '^[0-9]+[smhd]$' || printf '%s' "$ttl" | grep -Eq '^0+[smhd]$'; then
  echo "helm-issue-tokens: VAULT_SERVICES_TOKEN_TTL='$ttl' must be a positive number and one unit s, m, h or d; nothing was changed." >&2
  exit 1
fi
if ! printf '%s' "$max_ttl" | grep -Eq '^[0-9]+[smhd]$' || printf '%s' "$max_ttl" | grep -Eq '^0+[smhd]$'; then
  echo "helm-issue-tokens: VAULT_SERVICES_TOKEN_MAX_TTL='$max_ttl' must be a positive number and one unit s, m, h or d; nothing was changed." >&2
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

# The ledger: magnet-ops/vault-accessors/<svc>, key pending, one accessor per line (issued, not yet revoked).
# Writes use check-and-set on the version read just before, so two operators cannot drop each other's entry.
# ledger_read sets ledger_ver (0 when the entry does not exist) and ledger_list; it returns 1 on any read error
# other than "no value found", so a permission error never looks like an empty ledger.
ledger_read() {
  ledger_ver=0
  ledger_list=""
  if ! ledger_out="$(vault kv metadata get -mount="$mount" -format=json "$ledger_prefix/$1" 2>&1)"; then
    printf '%s' "$ledger_out" | grep -qi 'no value found' && return 0
    return 1
  fi
  ledger_ver="$(printf '%s' "$ledger_out" | tr -d ' \t\r\n' | sed -n 's/.*"current_version":\([0-9][0-9]*\).*/\1/p')"
  [ -n "$ledger_ver" ] || return 1
  if ! ledger_list="$(vault kv get -mount="$mount" -field=pending "$ledger_prefix/$1" 2>&1)"; then
    printf '%s' "$ledger_list" | grep -Eqi 'no value found|not present in secret' || return 1
    ledger_list=""
  fi
  return 0
}
ledger_put() {
  printf '%s' "$2" | vault kv put -mount="$mount" -cas="$ledger_ver" "$ledger_prefix/$1" pending=- >/dev/null 2>&1
}
ledger_has() {
  case "
$ledger_list
" in *"
$2
"*) return 0 ;; esac
  return 1
}
# ledger_add <svc> <accessor> and ledger_remove <svc> <accessor>: three tries (a lost CAS race re-reads).
ledger_add() {
  _try=0
  while [ "$_try" -lt 3 ]; do
    _try=$((_try + 1))
    ledger_read "$1" || return 1
    ledger_has "$1" "$2" && return 0
    ledger_put "$1" "$(printf '%s\n%s\n' "$ledger_list" "$2" | grep -v '^$' || true)" && return 0
  done
  return 1
}
ledger_remove() {
  _try=0
  while [ "$_try" -lt 3 ]; do
    _try=$((_try + 1))
    ledger_read "$1" || return 1
    ledger_has "$1" "$2" || return 0
    ledger_put "$1" "$(printf '%s\n' "$ledger_list" | grep -vxF -e "$2" -e '' || true)" && return 0
  done
  return 1
}

# Revoke by accessor. It revokes the token and its children; every caller has either just created the token
# or has checked that it is an orphan with only a magnet-<svc> policy (which grants no auth/token/create).
revoke_accessor() {
  vault write auth/token/revoke-accessor accessor="$1" >/dev/null 2>&1
}

if [ "$mode" = issue ]; then
  for svc in $services; do
    vault policy write "magnet-$svc" "$policy_dir/$svc.hcl" >/dev/null
  done
  for svc in $services; do
    created="$(vault token create -orphan -policy="magnet-$svc" -ttl="$ttl" -explicit-max-ttl="$max_ttl" -display-name="magnet-$svc" -format=json | tr -d ' \t\r\n')"
    token="$(printf '%s' "$created" | sed -n 's/.*"client_token":"\([^"]*\)".*/\1/p')"
    accessor="$(printf '%s' "$created" | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
    created=""
    if [ -z "$token" ]; then
      echo "helm-issue-tokens: Vault returned no token for $svc" >&2
      [ -z "$accessor" ] || echo "helm-issue-tokens: Vault did name an accessor, $accessor; if the token exists, revoke it with: vault token revoke -accessor $accessor" >&2
      exit 1
    fi
    if [ -z "$accessor" ]; then
      echo "helm-issue-tokens: Vault returned no accessor for the $svc token, so it cannot be recorded; it was not stored." >&2
      if printf '%s' "$token" | vault write auth/token/revoke-orphan token=- >/dev/null 2>&1; then
        echo "helm-issue-tokens: the new $svc token was revoked again." >&2
      else
        echo "helm-issue-tokens: the new $svc token could not be revoked and is still valid; find it with display name token-magnet-$svc in vault list auth/token/accessors." >&2
      fi
      exit 1
    fi
    # The token and its accessor go into one version, so every version that holds a token also names it.
    # A token that was not stored is useless and must not stay valid.
    if ! printf '%s' "$token" | vault kv put -mount="$mount" "magnet/$svc/vault" token=- accessor="$accessor" >/dev/null; then
      if revoke_accessor "$accessor"; then
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault; it was revoked again (accessor $accessor)." >&2
      else
        echo "helm-issue-tokens: could not store the $svc token at magnet/$svc/vault and could not revoke it either: it is still valid. Revoke it with: vault token revoke -accessor $accessor (this revokes the token's whole tree, which is safe here: it is an orphan with no children)" >&2
      fi
      exit 1
    fi
    token=""
    # The token is stored and may already be in use: it must not be revoked if only the ledger write fails.
    if ! ledger_add "$svc" "$accessor"; then
      echo "helm-issue-tokens: the $svc token (accessor $accessor) is stored at magnet/$svc/vault and valid, but its accessor could not be added to the ledger $ledger_prefix/$svc. Add it by hand (key pending, one accessor per line) or revoke-previous will find it only through the KV versions. Check that VAULT_TOKEN may create, read and update $mount/data/$ledger_prefix/* and read $mount/metadata/$ledger_prefix/*." >&2
      exit 1
    fi
    echo "helm-issue-tokens: issued the magnet-$svc token (accessor $accessor) and stored it at magnet/$svc/vault"
  done
  echo "helm-issue-tokens: the previous tokens are still valid. Restart the three services, then run revoke-previous."
  exit 0
fi

# revoke-previous.
# acc_of_token <token>: the accessor of a token, from a lookup (the JSON, which holds the token, stays in a
# variable). Sets aot_acc. Returns 0 found, 1 Vault says the token is gone ("bad token"), 2 any other failure.
# "permission denied" (with or without "invalid token") is the answer for an expired or revoked OPERATOR token,
# so it is never read as "gone". Vault's text is not echoed (it could carry the token).
acc_of_token() {
  aot_acc=""
  if aot_out="$(printf '%s' "$1" | vault write -format=json auth/token/lookup token=- 2>&1)"; then
    aot_acc="$(printf '%s' "$aot_out" | tr -d ' \t\r\n' | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
    aot_out=""
    [ -n "$aot_acc" ] && return 0
    return 2
  fi
  if printf '%s' "$aot_out" | grep -Eqi 'bad token' && ! printf '%s' "$aot_out" | grep -Eqi 'permission denied'; then
    aot_out=""
    return 1
  fi
  aot_out=""
  return 2
}

# The keep set: the operator token and the three current tokens, by accessor. Nothing here may be revoked.
if ! op_json="$(vault read -format=json auth/token/lookup-self 2>/dev/null)"; then
  echo "helm-issue-tokens: VAULT_TOKEN (the operator token) cannot be looked up. Log in again and run revoke-previous again. Nothing was revoked." >&2
  exit 1
fi
op_acc="$(printf '%s' "$op_json" | tr -d ' \t\r\n' | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')"
op_json=""
if [ -z "$op_acc" ]; then
  echo "helm-issue-tokens: cannot read the accessor of VAULT_TOKEN. Nothing was revoked." >&2
  exit 1
fi
keep="
$op_acc"
for svc in $services; do
  now="$(vault kv get -mount="$mount" -field=token "magnet/$svc/vault" 2>/dev/null)" || now=""
  if [ -z "$now" ]; then
    echo "helm-issue-tokens: magnet/$svc/vault holds no token; run issue first. Nothing was revoked." >&2
    exit 1
  fi
  cur_acc="$(vault kv get -mount="$mount" -field=accessor "magnet/$svc/vault" 2>/dev/null)" || cur_acc=""
  if [ -z "$cur_acc" ]; then
    # Stored before accessors were recorded: ask Vault whose token it is.
    rc=0
    acc_of_token "$now" || rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "helm-issue-tokens: cannot look up the current $svc token to learn its accessor, so it cannot be kept safe. Nothing was revoked. Run issue again, or check VAULT_TOKEN may update auth/token/lookup." >&2
      exit 1
    fi
    cur_acc="$aot_acc"
  fi
  now=""
  keep="$keep
$cur_acc"
done

# The candidates, one "accessor:svc" per line. svc names the policy the token must carry.
candidates=""
unreadable=0
lookup_failed=0
ledger_failed=0
for svc in $services; do
  meta="$(vault kv metadata get -mount="$mount" -format=json "magnet/$svc/vault" | tr -d ' \t\r\n')"
  version="$(printf '%s' "$meta" | sed -n 's/.*"current_version":\([0-9][0-9]*\).*/\1/p')"
  if [ -z "$version" ]; then
    echo "helm-issue-tokens: cannot read the version of magnet/$svc/vault. Nothing was revoked." >&2
    exit 1
  fi
  # Every older version, so two runs of `issue` in a row do not leave the first token behind. A version that
  # cannot be read (deleted, destroyed, or a read error) is counted and reported at the end: the token in it
  # may still be valid; the ledger below may still name it.
  v=1
  while [ "$v" -lt "$version" ]; do
    prev_acc="$(vault kv get -mount="$mount" -version="$v" -field=accessor "magnet/$svc/vault" 2>/dev/null)" || prev_acc=""
    if [ -z "$prev_acc" ]; then
      if prev="$(vault kv get -mount="$mount" -version="$v" -field=token "magnet/$svc/vault" 2>/dev/null)" && [ -n "$prev" ]; then
        # An entry from before accessors were recorded: turn its token into an accessor.
        rc=0
        acc_of_token "$prev" || rc=$?
        prev=""
        if [ "$rc" -eq 0 ]; then
          prev_acc="$aot_acc"
        elif [ "$rc" -eq 1 ]; then
          echo "helm-issue-tokens: a previous token (version $v of magnet/$svc/vault) is already gone; skipped"
        else
          lookup_failed=$((lookup_failed + 1))
          echo "helm-issue-tokens: WARNING: could not look up the token in version $v of magnet/$svc/vault (a permission or network error, which does not mean the token is gone); it may still be valid and was not revoked." >&2
        fi
      else
        unreadable=$((unreadable + 1))
        echo "helm-issue-tokens: WARNING: version $v of magnet/$svc/vault cannot be read (deleted, destroyed or an error); a token in it may still be valid. If it is only deleted: vault kv undelete -mount=$mount -versions=$v magnet/$svc/vault, then run revoke-previous again. The ledger may still name its accessor." >&2
      fi
    fi
    [ -z "$prev_acc" ] || candidates="$candidates
$prev_acc:$svc"
    v=$((v + 1))
  done
  if ledger_read "$svc"; then
    for l in $ledger_list; do
      candidates="$candidates
$l:$svc"
    done
  else
    ledger_failed=$((ledger_failed + 1))
    echo "helm-issue-tokens: WARNING: cannot read the ledger $ledger_prefix/$svc (a permission or network error); tokens only the ledger names were not considered." >&2
  fi
done
if [ -n "$old_shared" ]; then
  rc=0
  acc_of_token "$old_shared" || rc=$?
  if [ "$rc" -eq 0 ]; then
    candidates="$candidates
$aot_acc:services"
  elif [ "$rc" -eq 1 ]; then
    echo "helm-issue-tokens: VAULT_OLD_SHARED_TOKEN is already gone; skipped"
  else
    lookup_failed=$((lookup_failed + 1))
    echo "helm-issue-tokens: WARNING: could not look up VAULT_OLD_SHARED_TOKEN (a permission or network error, which does not mean the token is gone); it may still be valid and was not revoked." >&2
  fi
fi

# ledger_forget <accessor>: drop it from every ledger that names it (a failure only leaves a stale line, which
# the next run finds "invalid" and drops).
ledger_forget() {
  for _s in $services; do
    ledger_remove "$_s" "$1" || echo "helm-issue-tokens: WARNING: could not remove accessor $1 from the ledger $ledger_prefix/$_s; the next run will drop it." >&2
  done
}

# Why a looked-up token may not be revoked; prints nothing and returns 0 when it may.
# $1 flattened lookup-accessor JSON, $2 svc.
unsafe_reason() {
  _orphan="$(printf '%s' "$1" | sed -n 's/.*"orphan":\([a-z]*\).*/\1/p')"
  _pols="$(printf '%s' "$1" | sed -n 's/.*"policies":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' '\n' | sort | tr '\n' ' ')"
  _name="$(printf '%s' "$1" | sed -n 's/.*"display_name":"\([^"]*\)".*/\1/p')"
  if [ "$_orphan" != true ]; then
    echo "it is not an orphan, so revoking it would also revoke its child tokens"
    return 1
  fi
  # The policy and the display name must belong together: magnet-<svc> with token-magnet-<svc>, or the old
  # shared token's magnet-services with token-magnet-services (Vault adds the "token-" prefix).
  case "$_pols|$_name" in
    "default magnet-$2 |token-magnet-$2" | "default magnet-services |token-magnet-services") return 0 ;;
  esac
  case "$_pols" in
    "default magnet-$2 " | "default magnet-services ") echo "its display name is not token-magnet-$2" ;;
    *) echo "its policies are not exactly default and magnet-$2 (or magnet-services)" ;;
  esac
  return 1
}

revoked=0
revoke_failed=0
unsafe=0
seen=""
for entry in $candidates; do
  acc="${entry%%:*}"
  svc="${entry#*:}"
  case "
$seen
" in *"
$acc
"*) continue ;; esac
  seen="$seen
$acc"
  case "$keep
" in *"
$acc
"*)
    echo "helm-issue-tokens: a previous token (accessor $acc) is a current token or the operator token; skipped"
    continue
    ;;
  esac
  # Only Vault's own "invalid accessor" answer means the token is gone. Any other failure (a 403 because the
  # operator lacks update on auth/token/lookup-accessor, a network error) says nothing about the token: it may
  # still be valid, so it is counted and reported, never skipped as gone, and its ledger entry stays.
  if ! info="$(vault write -format=json auth/token/lookup-accessor accessor="$acc" 2>&1)"; then
    if printf '%s' "$info" | grep -Eqi 'invalid accessor' && ! printf '%s' "$info" | grep -Eqi 'permission denied'; then
      echo "helm-issue-tokens: a previous token (accessor $acc) is already gone; skipped"
      ledger_forget "$acc"
    else
      lookup_failed=$((lookup_failed + 1))
      echo "helm-issue-tokens: WARNING: could not look up the previous token with accessor $acc (a permission or network error, which does not mean the token is gone); it may still be valid and was not revoked." >&2
    fi
    continue
  fi
  info="$(printf '%s' "$info" | tr -d ' \t\r\n')"
  if ! reason="$(unsafe_reason "$info" "$svc")"; then
    unsafe=$((unsafe + 1))
    echo "helm-issue-tokens: WARNING: the previous token with accessor $acc was NOT revoked: $reason. Check it with vault token lookup -accessor $acc and revoke it by hand if it is yours to revoke: vault token revoke -accessor $acc" >&2
    continue
  fi
  if revoke_accessor "$acc"; then
    revoked=$((revoked + 1))
    ledger_forget "$acc"
  else
    revoke_failed=$((revoke_failed + 1))
    echo "helm-issue-tokens: WARNING: could not revoke the previous token with accessor $acc; it may still be valid. Check that VAULT_TOKEN may update auth/token/revoke-accessor." >&2
  fi
done
echo "helm-issue-tokens: revoked $revoked previous token(s)"
# An operator token that expired or was revoked during the run makes every later lookup fail like a dead
# previous token. Check it, so such a run never ends as a success.
if ! vault read auth/token/lookup-self >/dev/null 2>&1; then
  echo "helm-issue-tokens: VAULT_TOKEN (the operator token) is no longer valid, so the lookups above prove nothing. Log in again and run revoke-previous again." >&2
  exit 1
fi
if [ "$unreadable" -gt 0 ]; then
  echo "helm-issue-tokens: WARNING: $unreadable older KV version(s) could not be read; any token in them may still be valid unless the ledger named it (see above)." >&2
fi
if [ "$unsafe" -gt 0 ]; then
  echo "helm-issue-tokens: WARNING: $unsafe previous token(s) were not revoked because they are not plain magnet-<svc> orphan tokens (see above)." >&2
fi
if [ "$lookup_failed" -gt 0 ]; then
  echo "helm-issue-tokens: $lookup_failed previous token(s) could not be looked up and were not revoked. Check that VAULT_TOKEN may update auth/token/lookup and auth/token/lookup-accessor and that Vault is reachable, then run revoke-previous again." >&2
fi
if [ "$ledger_failed" -gt 0 ]; then
  echo "helm-issue-tokens: $ledger_failed ledger(s) could not be read. Check that VAULT_TOKEN may read $mount/data/$ledger_prefix/* and $mount/metadata/$ledger_prefix/*, then run revoke-previous again." >&2
fi
if [ "$revoke_failed" -gt 0 ]; then
  echo "helm-issue-tokens: $revoke_failed previous token(s) could not be revoked. Run revoke-previous again." >&2
fi
if [ $((lookup_failed + ledger_failed + revoke_failed)) -gt 0 ]; then
  exit 1
fi
