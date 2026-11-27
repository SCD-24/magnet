#!/bin/sh
# One-shot gate of deploy/compose/proxy.yml (#1020, S4). Runs in alpine with the rendered realm mounted
# at /realm (MAGNET_REALM_FILE overrides the path, for tests).
# Exit 0: the realm file may be imported behind the public proxy. Exit 1: it may not.
set -eu
f="${MAGNET_REALM_FILE:-/realm/magnet-realm.json}" # the override is for tests
d="${MAGNET_DOMAIN:?MAGNET_DOMAIN is not set}"
fail() { echo "proxy-guard: $*" >&2; exit 1; }
[ -f "$f" ] || fail "no $f: run deploy/install.sh --domain <name> to render the realm"
grep -q '"registrationAllowed": false,' "$f" || fail "the realm does not set registrationAllowed false"
# Any spacing: Jackson keeps the last duplicate key, so a later `"registrationAllowed":true` must fail too.
grep -Eq '"registrationAllowed"[[:space:]]*:[[:space:]]*"?true' "$f" && fail "the realm allows sign-up"
# A JSON \u escape can spell a key name ("redirect\u0055ris" is redirectUris to Jackson) and no grep for the plain
# name sees it. The source realm has none, so any backslash-u is refused (#1020, infosec 7209740198).
grep -qF '\u' "$f" && fail "the realm contains a backslash-u escape; write key names and URLs in plain text"
# Each key must occur exactly once in the file, counted per occurrence (grep -o), not per line: a hand-edited realm
# with a second value on the same line, or in a second client, would pass a line check (#1020, infosec 7209161701).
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
