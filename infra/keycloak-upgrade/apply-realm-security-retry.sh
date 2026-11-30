#!/bin/sh
# Runs apply-realm-security.sh from the Compose one-shot `keycloak-realm-security` and the Helm
# post-install/post-upgrade hook Job (#823 item A), so nobody has to run it by hand.
#
# Keycloak may still be starting (or still importing the realm) when this runs, and kcadm exits 1 for
# "cannot connect", "not logged in" and "realm not found" alike. So exit code 1 is retried, up to
# KC_WAIT_ATTEMPTS times (default 240), KC_WAIT_INTERVAL seconds apart (default 5): a window of 20 min.
# The window must outlast the admin lockout the script itself sets (maxFailureWaitSeconds=900, 15 min):
# anyone who can reach the master login can keep the admin locked for that long, and a shorter window
# lets them fail the install or upgrade (#933). infra/keycloak-realm-security-wiring.test.ts checks it.
#
# Every other non-zero code is final and passed on unchanged, never retried and never turned into 0:
#   2  missing admin credentials or a bad argument
#   3  the realm is stricter than the script's values; nothing was changed
#   4  the current realm values could not be read; nothing was changed
#   5  (--check-signup-only) a realm has sign-up open, or (--check-redirects) the magnet-web redirect
#      URIs, web origins or post-logout URI differ from https://$MAGNET_DOMAIN; nothing was changed
# If all attempts end in exit 1, this exits 1. It exits 0 only when the script exited 0.
#
# A wrong admin password most likely also exits 1 and is retried like "not ready": a bad credential
# means up to KC_WAIT_ATTEMPTS failed master-realm logins. Fix the credential rather than waiting.
# The admin password stays in the environment (KC_ADMIN_PASSWORD or the KC_BOOTSTRAP_ADMIN_* /
# KEYCLOAK_ADMIN* variables the script reads); it is never an argument and is never printed here.
# Arguments (e.g. --force) are passed to the script.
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
