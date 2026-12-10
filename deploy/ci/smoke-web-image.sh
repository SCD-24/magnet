#!/usr/bin/env bash
# Smoke test of the web-app image (deploy/docker/web-app.Dockerfile): it refuses bad start-up configuration and serves
# with good configuration. Used by .github/workflows/publish-images.yml (the pushed image, by digest, once per platform)
# and by .github/workflows/image-smoke.yml (an image built from the pull request).
#
#   deploy/ci/smoke-web-image.sh IMAGE      IMAGE is a name, name:tag or name@sha256:digest that docker can run
#
# Every container runs with NO network (--network none): the test needs nothing beyond the image, so it cannot reach
# any host, and it checks the server from inside with `docker exec ... curl`. The good-config container also runs the
# way the Helm chart runs the pod: read-only root file system, /tmp as the only writable path, all capabilities
# dropped, no new privileges.
#
# What it checks:
#   1. each bad value (a scheme that is not allowed, a quote, a space, a user name, an http WebSocket URL, an http tool
#      link) stops the container with a non-zero exit, a message that names the variable and never shows the value;
#   2. with good values: /healthz.json answers, / serves the page, /config.js holds exactly the values given and is
#      not cacheable, every response carries a Content-Security-Policy whose connect-src lists the origins given (and
#      only those), X-Frame-Options and nosniff;
#   3. with no values at all it still serves, with an empty config and connect-src 'self'.
# Needs bash, docker and coreutils (timeout). Exits 1 at the first failed check and prints which one.
set -euo pipefail

IMAGE="${1:-}"
[ -n "$IMAGE" ] && [ "$#" -eq 1 ] || { echo "usage: $0 IMAGE" >&2; exit 2; }
case "$IMAGE" in -*) echo "smoke: IMAGE must not start with '-'" >&2; exit 2 ;; esac

WAIT_S="${SMOKE_WAIT_S:-60}"
RUN_TIMEOUT_S="${SMOKE_RUN_TIMEOUT_S:-60}"
PORT=5173
CONTAINERS=()
fails=0

cleanup() {
  local c
  for c in ${CONTAINERS[@]+"${CONTAINERS[@]}"}; do docker rm -f "$c" >/dev/null 2>&1 || true; done
}
trap cleanup EXIT

fail() { echo "smoke: FAIL: $*" >&2; fails=$((fails + 1)); }
ok() { echo "smoke: ok: $*"; }

# A bad value must stop the container before nginx starts. NAME VALUE LEAK: LEAK is a fragment of VALUE that must
# not appear in the output (the message names the variable, never the value).
expect_refused() {
  local name="$1" value="$2" leak="$3" out rc=0
  out="$(timeout "$RUN_TIMEOUT_S" docker run --rm --network none -e "$name=$value" "$IMAGE" 2>&1)" || rc=$?
  if [ "$rc" = 0 ]; then fail "$name=<bad value> was accepted (container exited 0)"; return; fi
  if [ "$rc" = 124 ]; then fail "$name=<bad value> did not stop the container (it kept running)"; return; fi
  if ! grep -qF -- "$name" <<<"$out"; then fail "$name=<bad value>: exit $rc but the message does not name the variable"; return; fi
  if grep -qF -- "$leak" <<<"$out"; then fail "$name=<bad value>: the message shows the value"; return; fi
  ok "$name refused (exit $rc, names the variable, hides the value)"
}

# Start a container that must serve; sets CID. Extra docker run arguments (-e ...) follow.
start_serving() {
  CID="$(docker run -d --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges "$@" "$IMAGE")"
  CONTAINERS+=("$CID")
  local i
  for ((i = 0; i < WAIT_S; i++)); do
    if docker exec "$CID" curl -fsS "http://127.0.0.1:$PORT/healthz.json" >/dev/null 2>&1; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$CID" 2>/dev/null || echo false)" != true ]; then
      echo "smoke: the container stopped; its log:" >&2
      docker logs "$CID" >&2 || true
      return 1
    fi
    sleep 1
  done
  echo "smoke: no answer from /healthz.json after ${WAIT_S}s; the log:" >&2
  docker logs "$CID" >&2 || true
  return 1
}

# GET path: prints the response headers, a blank line, then the body.
fetch() { docker exec "$CID" curl -sS -i "http://127.0.0.1:$PORT$1"; }

header_of() { # response, header name: the value of the first such header (case-insensitive)
  { grep -i -m1 "^$2:" <<<"$1" || true; } | tr -d '\r' | sed -E 's/^[^:]*:[[:space:]]*//'
}

expect_contains() { # label, text, fragment
  if grep -qF -- "$3" <<<"$2"; then ok "$1"; else fail "$1: expected '$3'"; fi
}

check_headers() { # label, response
  local csp
  csp="$(header_of "$2" content-security-policy)"
  [ -n "$csp" ] || fail "$1: no Content-Security-Policy header"
  case "$csp" in *"frame-ancestors 'none'"*) ;; *) fail "$1: the CSP lacks frame-ancestors 'none'" ;; esac
  case "$csp" in *"unsafe-eval"*) fail "$1: the CSP allows unsafe-eval" ;; esac
  [ "$(header_of "$2" x-frame-options)" = DENY ] || fail "$1: X-Frame-Options is not DENY"
  [ "$(header_of "$2" x-content-type-options)" = nosniff ] || fail "$1: X-Content-Type-Options is not nosniff"
}

echo "smoke: image $IMAGE"

# 1. Bad values.
expect_refused VITE_PLATFORM_API_URL 'javascript:alert(1)' 'alert(1)'
expect_refused VITE_PLATFORM_API_URL 'https://api.example.com";alert(2);//' 'alert(2)'
expect_refused VITE_PLATFORM_WS_URL 'http://ws-plain.example.com' 'ws-plain.example.com'
expect_refused VITE_OIDC_CLIENT_ID 'bad client id' 'bad client'
expect_refused VITE_TOOL_REQUEST_URL 'http://tool-plain.example.com' 'tool-plain.example.com'
expect_refused VITE_EVENT_INGESTION_URL 'https://user:secretpw@events.example.com' 'secretpw'
expect_refused VITE_OIDC_ISSUER "https://id.example.com/realms/magnet;add_header X-Evil 1" 'X-Evil'

# 2. Good values.
API=https://api.example.test:4000
WS=wss://api.example.test:4000
EVENTS=https://events.example.test:4010
ISSUER=https://id.example.test/realms/magnet
if start_serving -e "VITE_PLATFORM_API_URL=$API" -e "VITE_PLATFORM_WS_URL=$WS" -e "VITE_EVENT_INGESTION_URL=$EVENTS" \
  -e "VITE_OIDC_ISSUER=$ISSUER" -e VITE_OIDC_CLIENT_ID=magnet-web; then
  health="$(fetch /healthz.json)"
  expect_contains "/healthz.json answers 200" "$(head -n 1 <<<"$health")" " 200"
  check_headers "/healthz.json" "$health"
  index="$(fetch /)"
  expect_contains "/ answers 200" "$(head -n 1 <<<"$index")" " 200"
  expect_contains "/ serves the page" "$index" "<html"
  check_headers "/" "$index"
  config="$(fetch /config.js)"
  expect_contains "/config.js answers 200" "$(head -n 1 <<<"$config")" " 200"
  expect_contains "/config.js is not cacheable" "$(header_of "$config" cache-control)" "no-store"
  for want in "\"VITE_PLATFORM_API_URL\":\"$API\"" "\"VITE_PLATFORM_WS_URL\":\"$WS\"" \
    "\"VITE_EVENT_INGESTION_URL\":\"$EVENTS\"" "\"VITE_OIDC_ISSUER\":\"$ISSUER\"" '"VITE_OIDC_CLIENT_ID":"magnet-web"'; do
    expect_contains "/config.js holds ${want%%:*}" "$config" "$want"
  done
  check_headers "/config.js" "$config"
  csp="$(header_of "$index" content-security-policy)"
  expect_contains "connect-src lists the API origin" "$csp" "$API"
  expect_contains "connect-src lists the WebSocket origin" "$csp" "$WS"
  expect_contains "connect-src lists the event-ingestion origin" "$csp" "$EVENTS"
  expect_contains "connect-src lists the issuer origin" "$csp" "https://id.example.test"
  case "$csp" in *"realms/magnet"*) fail "connect-src carries a path (an origin only was expected)" ;; esac
  docker rm -f "$CID" >/dev/null 2>&1 || true
else
  fail "the container with good values did not serve"
fi

# 3. No values at all: still serves, with an empty config and connect-src 'self'.
if start_serving; then
  config="$(fetch /config.js)"
  expect_contains "empty start: /config.js is an empty config" "$config" "Object.freeze({})"
  csp="$(header_of "$(fetch /)" content-security-policy)"
  expect_contains "empty start: connect-src is 'self' only" "$csp" "connect-src 'self'; "
else
  fail "the container with no values did not serve"
fi

if [ "$fails" -gt 0 ]; then echo "smoke: $fails check(s) failed" >&2; exit 1; fi
echo "smoke: all checks passed"
