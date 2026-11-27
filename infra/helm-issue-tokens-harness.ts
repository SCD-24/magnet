/**
 * Stand-in `vault` CLI for infra/helm-issue-tokens.test.ts (#819): a shell script that keeps its state in files,
 * so the real helm-issue-tokens.sh runs end to end without a Vault server.
 *
 * State (all under $FAKE_VAULT_DIR):
 *   tokens                 one valid token per line (the operator token included)
 *   ever                   every token that ever existed, so a test can scan the output for all of them
 *   acc.<token>            the accessor of a token; tok.<accessor> holds the token back
 *   meta.<accessor>        orphan=<true|false>, policies=<a,b>, display=<display_name as Vault reports it>
 *   children.<token>       tokens created from it: a revoke by accessor takes them too (a tree revoke)
 *   kv/<path>/<n>/<key>    one file per key of KV version n; kv/<path>/current is the current version
 *   calls.log              arguments only, never stdin; revoked.log: the accessor of every revoke-accessor
 *   seq                    token counter
 * Flags (empty files): kv-put-fails (writes to magnet/*), ledger-put-fails, ledger-read-fails, revoke-fails,
 *   no-accessor (token create answers without one), kill-operator-on-lookup. lookup-fails and
 *   lookup-accessor-fails hold the error text.
 * Only the calls the script is meant to make are understood; anything else exits 3. A token is never accepted
 * as an argument.
 */
export const fakeVault = (operator: string): string => `#!/bin/sh
d="$FAKE_VAULT_DIR"
echo "$*" >> "$d/calls.log"
[ "$VAULT_TOKEN" = "${operator}" ] || { echo "permission denied" >&2; exit 2; }
json=""; n=$#; i=0
while [ "$i" -lt "$n" ]; do a="$1"; shift; case "$a" in -format=json) json=1 ;; *) set -- "$@" "$a" ;; esac; i=$((i + 1)); done
for a in "$@"; do case "$a" in -version=*) ver="\${a#-version=}" ;; -policy=*) pol="\${a#-policy=}" ;; -display-name=*) disp="\${a#-display-name=}" ;; -cas=*) cas="\${a#-cas=}" ;; esac; done
last=""; for a in "$@"; do case "$a" in -*|*=*) ;; *) last="$a" ;; esac; done
arg() { for a in "$@"; do case "$a" in "$key"=*) echo "\${a#"$key"=}"; return ;; esac; done; }
tokens_without() { grep -vx "$1" "$d/tokens" > "$d/tokens.new" || true; mv "$d/tokens.new" "$d/tokens"; }
case "$1 $2" in
  "policy write") [ -s "$4" ] || exit 2; cp "$4" "$d/policy.$3" ;;
  "token create")
    # Only -format=json is understood: the script must read the accessor, so a plain -field=token is a failure.
    [ -n "$json" ] || exit 3
    n=$(cat "$d/seq" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$d/seq"
    t="tok-$n-$pol"; a="acc-$n"
    echo "$t" >> "$d/tokens"; echo "$t" >> "$d/ever"; echo "$a" > "$d/acc.$t"; echo "$t" > "$d/tok.$a"
    o=false; case " $* " in *" -orphan "*) o=true ;; esac
    printf 'orphan=%s\\npolicies=default,%s\\ndisplay=token-%s\\n' "$o" "$pol" "$disp" > "$d/meta.$a"
    [ -f "$d/no-accessor" ] && a=""
    printf '{"request_id":"r","auth":{"client_token":"%s","accessor":"%s","policies":["default","%s"]}}\\n' "$t" "$a" "$pol" ;;
  "write auth/token/lookup")
    [ "$3" = "token=-" ] || exit 3
    [ -f "$d/lookup-fails" ] && { cat "$d/lookup-fails" >&2; exit 2; }
    [ -f "$d/kill-operator-on-lookup" ] && touch "$d/operator-dead"
    t="$(cat)"; grep -qx "$t" "$d/tokens" 2>/dev/null || { echo "Code: 403. Errors: * bad token" >&2; exit 2; }
    printf '{"data":{"accessor":"%s","id":"%s","orphan":true}}\\n' "$(cat "$d/acc.$t")" "$t" ;;
  "write auth/token/lookup-accessor")
    key=accessor; a="$(arg "$@")"; [ -n "$a" ] || exit 3
    [ -f "$d/lookup-accessor-fails" ] && { cat "$d/lookup-accessor-fails" >&2; exit 2; }
    [ -f "$d/kill-operator-on-lookup" ] && touch "$d/operator-dead"
    t="$(cat "$d/tok.$a" 2>/dev/null || true)"
    if [ -z "$t" ] || ! grep -qx "$t" "$d/tokens" 2>/dev/null; then
      echo "Error writing data to auth/token/lookup-accessor: Code: 400. Errors: * invalid accessor" >&2; exit 2
    fi
    o=$(sed -n 's/^orphan=//p' "$d/meta.$a"); p=$(sed -n 's/^policies=//p' "$d/meta.$a"); dn=$(sed -n 's/^display=//p' "$d/meta.$a")
    pj=$(printf '%s' "$p" | sed 's/[^,][^,]*/"&"/g')
    printf '{"data":{"accessor":"%s","id":"","orphan":%s,"policies":[%s],"display_name":"%s"}}\\n' "$a" "$o" "$pj" "$dn" ;;
  "read auth/token/lookup-self")
    [ -f "$d/operator-dead" ] && { echo "Code: 403. Errors: * permission denied * invalid token" >&2; exit 2; }
    if [ -n "$json" ]; then printf '{"data":{"accessor":"%s","id":"%s"}}\\n' "$(cat "$d/acc.$VAULT_TOKEN")" "$VAULT_TOKEN"; else echo "Key Value"; fi ;;
  "write auth/token/revoke-accessor")
    # A revoke by accessor takes the whole tree: the children listed in children.<token> go too.
    key=accessor; a="$(arg "$@")"; [ -n "$a" ] || exit 3
    [ -f "$d/revoke-fails" ] && { echo "revoke failed" >&2; exit 2; }
    t="$(cat "$d/tok.$a" 2>/dev/null || true)"; [ -n "$t" ] || { echo "Code: 400. Errors: * invalid accessor" >&2; exit 2; }
    echo "$a" >> "$d/revoked.log"; tokens_without "$t"
    for c in $(cat "$d/children.$t" 2>/dev/null); do tokens_without "$c"; done ;;
  "write auth/token/revoke-orphan")
    # Only used to take back a token whose accessor is unknown (it cannot be recorded or stored).
    [ "$3" = "token=-" ] || exit 3
    [ -f "$d/revoke-fails" ] && { echo "revoke failed" >&2; exit 2; }
    t="$(cat)"; echo "token:$t" >> "$d/revoked.log"; tokens_without "$t" ;;
  "kv put")
    case "$last" in
      magnet/*) [ -f "$d/kv-put-fails" ] && { echo "write failed" >&2; exit 2; } ;;
      *) [ -f "$d/ledger-put-fails" ] && { echo "write failed" >&2; exit 2; } ;;
    esac
    cur=$(cat "$d/kv/$last/current" 2>/dev/null || echo 0)
    [ -z "\${cas:-}" ] || [ "$cas" = "$cur" ] || { echo "Code: 400. Errors: * check-and-set parameter did not match the current version" >&2; exit 2; }
    v=$((cur + 1)); mkdir -p "$d/kv/$last/$v"
    for a in "$@"; do case "$a" in -*) ;; *=-) cat > "$d/kv/$last/$v/\${a%=-}" ;; *=*) printf '%s' "\${a#*=}" > "$d/kv/$last/$v/\${a%%=*}" ;; esac; done
    echo "$v" > "$d/kv/$last/current" ;;
  "kv get")
    case "$last" in magnet-ops/*) [ -f "$d/ledger-read-fails" ] && { echo "Code: 403. Errors: * permission denied" >&2; exit 2; } ;; esac
    [ -f "$d/kv/$last/current" ] || { echo "No value found at secret/data/$last" >&2; exit 2; }
    v="\${ver:-$(cat "$d/kv/$last/current")}"
    [ -d "$d/kv/$last/$v" ] || { echo "No value found at secret/data/$last" >&2; exit 2; }
    f="$(printf '%s\\n' "$@" | sed -n 's/^-field=//p')"
    [ -f "$d/kv/$last/$v/$f" ] || { echo "Field \\"$f\\" not present in secret" >&2; exit 2; }
    cat "$d/kv/$last/$v/$f"; echo ;;
  "kv metadata")
    case "$last" in magnet-ops/*) [ -f "$d/ledger-read-fails" ] && { echo "Code: 403. Errors: * permission denied" >&2; exit 2; } ;; esac
    [ -f "$d/kv/$last/current" ] || { echo "No value found at secret/metadata/$last" >&2; exit 2; }
    printf '{\\n  "data": {\\n    "current_version": %s,\\n    "oldest_version": 0\\n  }\\n}\\n' "$(cat "$d/kv/$last/current")" ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`;
