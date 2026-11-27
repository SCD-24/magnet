#!/usr/bin/env bash
# External acceptance checks of a Magnet install behind the bundled proxy (#1020, S4; list from the
# infosec S4 design check, issuecomment-7204580407). Run it from ANOTHER host, not the server:
#
#   deploy/acceptance.sh --domain magnet.example.com
#
# Exit 0 only when every check passes. Needs bash and curl. The port check uses bash's /dev/tcp.
# Test hooks (scripts/install.test.mjs): MAGNET_ACCEPT_SCHEME (default https), MAGNET_ACCEPT_CONNECT_TO
# (host:port, passed to curl --connect-to for every name), MAGNET_ACCEPT_SKIP_PORTS=1.
#
# Not checked here, do by hand: that a forged X-Forwarded-For is not the address in the Keycloak login
# event (needs the admin console), and that the login page renders with its CSS (needs a browser).
set -uo pipefail

domain=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --domain) domain="${2:-}"; shift 2 ;;
    --domain=*) domain="${1#--domain=}"; shift ;;
    *) echo "usage: $0 --domain <name>" >&2; exit 2 ;;
  esac
done
[[ "$domain" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
  || { echo "usage: $0 --domain <plain lowercase DNS name>" >&2; exit 2; }

scheme="${MAGNET_ACCEPT_SCHEME:-https}"
fails=0
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1" >&2; fails=$((fails + 1)); }

# curl_to <host> <curl args...>: --path-as-is keeps %2f and dot segments exactly as written.
curl_to() {
  local host="$1"; shift
  local opts=(-sS --max-time 20 --path-as-is)
  if [ -n "${MAGNET_ACCEPT_CONNECT_TO:-}" ]; then
    opts+=(--connect-to "$host:80:${MAGNET_ACCEPT_CONNECT_TO}" --connect-to "$host:443:${MAGNET_ACCEPT_CONNECT_TO}")
  fi
  curl "${opts[@]}" "$@"
}
code() { # host path [curl args...] -> http status
  local host="$1" path="$2"; shift 2
  curl_to "$host" -o /dev/null -w '%{http_code}' "$@" "$scheme://$host$path" 2>/dev/null || true
}
body() { local host="$1" path="$2"; shift 2; curl_to "$host" "$@" "$scheme://$host$path" 2>/dev/null || true; }

expect_code() { # label host path "allowed codes (space separated)" [curl args]
  local label="$1" host="$2" path="$3" allowed="$4"; shift 4
  local c; c="$(code "$host" "$path" "$@")"
  case " $allowed " in *" $c "*) pass "$label -> $c" ;; *) fail "$label -> $c (expected $allowed)" ;; esac
}

web="$domain" api="api.$domain" events="events.$domain" auth="auth.$domain"
realm=/realms/magnet

echo "== should answer"
expect_code "web /" "$web" / "200"
expect_code "web /oauth/callback" "$web" /oauth/callback "200"
expect_code "web /callback" "$web" /callback "200"
expect_code "api /healthz" "$api" /healthz "200"
expect_code "events /v1/messages (401 is fine)" "$events" /v1/messages "200 401 405"
expect_code "keycloak discovery" "$auth" "$realm/.well-known/openid-configuration" "200"
expect_code "keycloak /resources/ asset" "$auth" /resources/ "200 301 302 403 404" # a real asset path needs a browser; this only proves the route exists

issuer="$(body "$auth" "$realm/.well-known/openid-configuration" | sed -n 's/.*"issuer" *: *"\([^"]*\)".*/\1/p' | head -n 1)"
if [ "$issuer" = "$scheme://$auth$realm" ]; then pass "discovery issuer is $issuer"; else fail "discovery issuer is '$issuer', expected $scheme://$auth$realm"; fi

ws="$(curl_to "$api" -o /dev/null -w '%{http_code}' -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$scheme://$api/v1/stream" 2>/dev/null || true)"
# curl reports 101, then waits for a close; a timeout after the 101 still prints it.
case "$ws" in 101) pass "api WebSocket upgrade on /v1/stream -> 101" ;; *) fail "api WebSocket upgrade on /v1/stream -> '$ws' (expected 101)" ;; esac

echo "== must never be Keycloak content"
for p in / /admin /admin/ /realms/master /realms/master/ /realms/MASTER/ /js/keycloak.js; do
  expect_code "auth $p" "$auth" "$p" "400 404"
done
for p in '/realms/magnet%2F..%2Fmaster/' '/realms/magnet/../master/' '/realms/magnet%2f..%2fmaster/' '/realms/magnet/%2e%2e/master/'; do
  expect_code "auth $p" "$auth" "$p" "400 404"
done

echo "== sign-up closed"
reg="$(body "$auth" "$realm/protocol/openid-connect/registrations?client_id=magnet-web&response_type=code&scope=openid&redirect_uri=$scheme%3A%2F%2F$domain%2Fcallback")"
if printf '%s' "$reg" | grep -qiE 'password-confirm|name="username"|Register'; then fail "auth registrations shows a registration form"; else pass "auth registrations shows no registration form"; fi

echo "== redirect URI must be exact"
for ru in "$scheme%3A%2F%2F$domain.evil.example%2F" "$scheme%3A%2F%2F$domain%2Fx" "$scheme%3A%2F%2F$domain%2F%2A"; do
  r="$(curl_to "$auth" -o "$tmp" -w '%{http_code}' "$scheme://$auth$realm/protocol/openid-connect/auth?client_id=magnet-web&response_type=code&scope=openid&redirect_uri=$ru" 2>/dev/null || true)"
  if [ "$r" = 400 ] || grep -qi 'invalid.*redirect' "$tmp" 2>/dev/null; then pass "redirect_uri $ru refused"; else fail "redirect_uri $ru not refused (status $r)"; fi
done
r="$(curl_to "$auth" -o /dev/null -w '%{http_code}' "$scheme://$auth$realm/protocol/openid-connect/auth?client_id=magnet-web&response_type=code&scope=openid&redirect_uri=$scheme%3A%2F%2F$domain%2Fcallback&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256" 2>/dev/null || true)"
case "$r" in 200|302|303) pass "the exact redirect_uri is accepted -> $r" ;; *) fail "the exact redirect_uri is not accepted -> $r" ;; esac

if [ "${MAGNET_ACCEPT_SKIP_PORTS:-}" != 1 ]; then
  echo "== only 80 and 443 are open (a closed or filtered port is fine)"
  for p in 22:skip 5432 7233 8080 8200 8210 8233 8443 9000 9001 4000 4010 4011 4100 4101 4102 4103 4200 4201 4240; do
    case "$p" in *:skip) continue ;; esac
    if (exec 3<>"/dev/tcp/$domain/$p") 2>/dev/null; then fail "port $p is open"; else pass "port $p closed"; fi
  done
fi

echo
if [ "$fails" -eq 0 ]; then echo "acceptance: all checks passed for $domain"; else echo "acceptance: $fails check(s) FAILED for $domain" >&2; exit 1; fi
