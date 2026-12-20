#!/bin/sh
set -eu
set -f

mode="${MAGNET_NODE_ENV:-}"
addr="${MAGNET_BIND_ADDR:-}"

is_loopback() {
  case "$1" in
    '' | '::1' | '[::1]' | localhost) return 0 ;;
  esac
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
