#!/bin/sh
# One-shot Compose check (#819): refuses a non-loopback MAGNET_BIND_ADDR in production mode.
#
# Every Compose service that publishes a port waits for this service to complete successfully, so
# `docker compose up` in production mode (MAGNET_NODE_ENV=production, set by
# deploy/compose/production.env) publishes nothing when MAGNET_BIND_ADDR is not loopback: Temporal
# has no auth and Vault serves plain HTTP on those ports. There is no opt-out; Compose production
# mode is not supported for internet-facing or multi-user use (use the Helm chart).
#
# Loopback means empty (Compose then uses 127.0.0.1), an IPv4 address in 127.0.0.0/8, ::1, [::1]
# or localhost.
# Outside production mode any value passes (a dev host may publish on a LAN or VPN address).
#
# Exit 0: allowed. Exit 1: refused (production mode and a non-loopback address).
set -eu
# No pathname expansion: the address is split on dots below and must never glob.
set -f

mode="${MAGNET_NODE_ENV:-}"
addr="${MAGNET_BIND_ADDR:-}"

is_loopback() {
  case "$1" in
    '' | '::1' | '[::1]' | localhost) return 0 ;;
  esac
  # 127.a.b.c with four numeric octets of 0-255.
  # A trailing dot would be dropped by the field split below, so refuse it here.
  case "$1" in
    *. | *..*) return 1 ;;
    127.*) ;;
    *) return 1 ;;
  esac
  old_ifs="$IFS"
  IFS=.
  # shellcheck disable=SC2086 # split on dots on purpose
  set -- $1
  IFS="$old_ifs"
  [ "$#" -eq 4 ] || return 1
  for octet in "$@"; do
    case "$octet" in
      '' | *[!0-9]*) return 1 ;;
    esac
    [ "${#octet}" -le 3 ] || return 1
    [ "$octet" -le 255 ] || return 1
  done
  return 0
}

if [ "$mode" != production ]; then
  echo "bind-guard: not production mode; MAGNET_BIND_ADDR='${addr}' allowed"
  exit 0
fi

if is_loopback "$addr"; then
  echo "bind-guard: production mode; MAGNET_BIND_ADDR='${addr}' is loopback"
  exit 0
fi

echo "bind-guard: refusing MAGNET_BIND_ADDR='${addr}' in production mode (MAGNET_NODE_ENV=production)." >&2
echo "bind-guard: it would publish unauthenticated Temporal and plain-HTTP Vault beyond this host." >&2
echo "bind-guard: unset it (loopback) and put a TLS reverse proxy in front, or use the Helm chart (#787, #819)." >&2
exit 1
