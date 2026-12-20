#!/bin/sh
set -eu
f="${MAGNET_REALM_FILE:-/realm/magnet-realm.json}"
d="${MAGNET_DOMAIN:?MAGNET_DOMAIN is not set}"
fail() { echo "proxy-guard: $*" >&2; exit 1; }
[ -f "$f" ] || fail "no $f: run deploy/install.sh --domain <name> to render the realm"
grep -q '"registrationAllowed": false,' "$f" || fail "the realm does not set registrationAllowed false"
grep -Eq '"registrationAllowed"[[:space:]]*:[[:space:]]*"?true' "$f" && fail "the realm allows sign-up"
grep -qF '\u' "$f" && fail "the realm contains a backslash-u escape; write key names and URLs in plain text"
once() { [ "$(grep -o "$1" "$f" | wc -l)" -eq 1 ] || fail "$2 must be set exactly once"; }
once '"redirectUris"' redirectUris
once '"webOrigins"' webOrigins
once 'post\.logout\.redirect\.uris' post-logout-URI
grep -qF "\"redirectUris\": [\"https://$d/callback\"]," "$f" || fail "redirectUris are not exactly https://$d/callback"
grep -qF "\"webOrigins\": [\"https://$d\"]," "$f" || fail "webOrigins are not exactly https://$d"
grep -qF "\"post.logout.redirect.uris\": \"https://$d\"" "$f" || fail "post-logout URI is not exactly https://$d"
grep -qi localhost "$f" && fail "the realm still names localhost"
grep -E '"(redirectUris|webOrigins)"|post.logout.redirect.uris' "$f" | grep -q '\*' && fail "wildcard in redirect URIs or web origins"
echo "proxy-guard: realm ok for $d"
