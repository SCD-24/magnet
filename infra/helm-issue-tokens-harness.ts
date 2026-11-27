/**
 * Stand-in `vault` CLI for infra/helm-issue-tokens.test.ts (#819): a shell script that keeps its state in files,
 * so the real helm-issue-tokens.sh runs end to end without a Vault server.
 */
// State: tokens (one valid token per line), kv/<svc>/<version> (token values), kv/<svc>/current,
// pol.<token> (policy of a created token), calls.log (arguments only, never stdin), revoked.log (the token each revoke read from stdin), seq (token counter).
export const fakeVault = (operator: string): string => `#!/bin/sh
d="$FAKE_VAULT_DIR"
echo "$*" >> "$d/calls.log"
[ "$VAULT_TOKEN" = "${operator}" ] || { echo "permission denied" >&2; exit 2; }
for a in "$@"; do case "$a" in -version=*) ver="\${a#-version=}" ;; -policy=*) pol="\${a#-policy=}" ;; esac; done
last=""; for a in "$@"; do case "$a" in -*|token=*) ;; *) last="$a" ;; esac; done
case "$1 $2" in
  "policy write") [ -s "$4" ] || exit 2; cp "$4" "$d/policy.$3" ;;
  "token create")
    n=$(cat "$d/seq" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "$d/seq"
    t="tok-$n-$pol"
    echo "$t" >> "$d/tokens"; echo "$pol" > "$d/pol.$t"
    # Only -format=json is understood: the script must read the accessor, so a plain -field=token is a failure.
    case " $* " in *" -format=json "*) ;; *) exit 3 ;; esac
    printf '{"request_id":"r","auth":{"client_token":"%s","accessor":"acc-%s","policies":["default","%s"]}}\\n' "$t" "$n" "$pol" ;;
  "write auth/token/lookup")
    [ "$3" = "token=-" ] || exit 3
    [ -f "$d/lookup-fails" ] && { cat "$d/lookup-fails" >&2; exit 2; }
    [ -f "$d/kill-operator-on-lookup" ] && touch "$d/operator-dead"
    t="$(cat)"; grep -qx "$t" "$d/tokens" 2>/dev/null || { echo "Code: 403. Errors: * bad token" >&2; exit 2; } ;;
  "token lookup")
    [ "$3" = "-self" ] || exit 3
    [ -f "$d/operator-dead" ] && { echo "Code: 403. Errors: * permission denied * invalid token" >&2; exit 2; }
    echo "Key Value" ;;
  "write auth/token/revoke-orphan")
    [ "$3" = "token=-" ] || exit 3
    [ -f "$d/revoke-fails" ] && { echo "revoke failed" >&2; exit 2; }
    t="$(cat)"; echo "$t" >> "$d/revoked.log"
    grep -vx "$t" "$d/tokens" > "$d/tokens.new" || true; mv "$d/tokens.new" "$d/tokens" ;;
  "write auth/token/revoke")
    # The default revoke takes the whole tree: the children listed in children.<token> go too.
    [ "$3" = "token=-" ] || exit 3
    t="$(cat)"; echo "$t" >> "$d/revoked.log"
    grep -vx "$t" "$d/tokens" > "$d/tokens.new" || true; mv "$d/tokens.new" "$d/tokens"
    for c in $(cat "$d/children.$t" 2>/dev/null); do
      grep -vx "$c" "$d/tokens" > "$d/tokens.new" || true; mv "$d/tokens.new" "$d/tokens"
    done ;;
  "kv put")
    [ -f "$d/kv-put-fails" ] && { echo "write failed" >&2; exit 2; }
    mkdir -p "$d/kv/$last"
    n=$(cat "$d/kv/$last/current" 2>/dev/null || echo 0); n=$((n + 1))
    cat > "$d/kv/$last/$n"; echo "$n" > "$d/kv/$last/current" ;;
  "kv get")
    [ -f "$d/kv/$last/current" ] || { echo "no value found" >&2; exit 2; }
    v="\${ver:-$(cat "$d/kv/$last/current")}"
    [ -f "$d/kv/$last/$v" ] || { echo "no version" >&2; exit 2; }
    cat "$d/kv/$last/$v"; echo ;;
  "kv metadata")
    [ -f "$d/kv/$last/current" ] || { echo "no metadata" >&2; exit 2; }
    printf '{\\n  "data": {\\n    "current_version": %s,\\n    "oldest_version": 0\\n  }\\n}\\n' "$(cat "$d/kv/$last/current")" ;;
  *) echo "unexpected: $*" >&2; exit 3 ;;
esac
`;
