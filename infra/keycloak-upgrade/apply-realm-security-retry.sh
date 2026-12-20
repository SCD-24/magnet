#!/bin/sh
set -u

DIR="$(dirname "$0")"
ATTEMPTS="${KC_WAIT_ATTEMPTS:-240}"
INTERVAL="${KC_WAIT_INTERVAL:-5}"
case "$ATTEMPTS" in '' | *[!0-9]* | ?????* | 0*)
  echo "KC_WAIT_ATTEMPTS must be a positive integer of at most 4 digits" >&2
  exit 2
  ;;
esac
case "$INTERVAL" in '' | *[!0-9]* | ?????*)
  echo "KC_WAIT_INTERVAL must be a non-negative integer of at most 4 digits" >&2
  exit 2
  ;;
esac

n=1
while :; do
  rc=0
  sh "$DIR/apply-realm-security.sh" "$@" || rc=$?
  [ "$rc" -eq 1 ] || exit "$rc"
  if [ "$n" -ge "$ATTEMPTS" ]; then
    echo "apply-realm-security: Keycloak not ready or realm missing after $n attempts; giving up" >&2
    exit 1
  fi
  echo "apply-realm-security: attempt $n of $ATTEMPTS failed (exit 1), retrying in ${INTERVAL}s" >&2
  n=$((n + 1))
  sleep "$INTERVAL"
done
