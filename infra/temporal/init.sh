#!/bin/sh
# Idempotently create the Temporal namespace the services use (compose one-shot `temporal-init`).
# Replaces the namespace step of the old auto-setup image.
#
#   1. Wait until the Temporal frontend at $TEMPORAL_ADDRESS reports SERVING.
#   2. Create namespace $TEMPORAL_NAMESPACE with retention $TEMPORAL_NAMESPACE_RETENTION if it does
#      not exist yet. An existing namespace is left exactly as it is (its retention is not changed).
# Safe to re-run: the create step runs only when `namespace describe` cannot find the namespace, and
# a create that fails because the namespace already exists (describe failed transiently, or another
# run created it meanwhile) counts as success. Any other create failure is fatal.
# Overrides (tests): TEMPORAL_INIT_TRIES (integer >= 1), TEMPORAL_INIT_SLEEP (integer >= 0
# seconds); any other value exits 1.
set -eu

: "${TEMPORAL_ADDRESS:?TEMPORAL_ADDRESS is required}"
: "${TEMPORAL_NAMESPACE:?TEMPORAL_NAMESPACE is required}"
: "${TEMPORAL_NAMESPACE_RETENTION:?TEMPORAL_NAMESPACE_RETENTION is required}"
tries="${TEMPORAL_INIT_TRIES:-60}"
pause="${TEMPORAL_INIT_SLEEP:-2}"

# require_int <name> <value> <minimum>: exit 1 unless value is a decimal integer >= minimum.
require_int() {
  case "$2" in
    '' | *[!0-9]*) ;;
    *) if [ "$2" -ge "$3" ]; then return; fi ;;
  esac
  echo "temporal-init: $1 must be an integer >= $3, got '$2'" >&2
  exit 1
}

# `temporal operator cluster health` reads TEMPORAL_ADDRESS and prints the status alone on one line
# (SERVING once the frontend is up). -x matches the whole line, so NOT_SERVING does not count.
wait_for_server() {
  attempt=0
  until temporal operator cluster health 2>/dev/null | grep -qx SERVING; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge "$tries" ]; then
      echo "temporal-init: temporal at $TEMPORAL_ADDRESS did not report SERVING" >&2
      exit 1
    fi
    sleep "$pause"
  done
}

namespace_exists() {
  temporal operator namespace describe --namespace "$TEMPORAL_NAMESPACE" >/dev/null 2>&1
}

# A duplicate create fails with `Namespace "<name>" already exists` (temporal CLI in admin-tools 1.32.2).
create_namespace() {
  echo "temporal-init: creating namespace $TEMPORAL_NAMESPACE (retention $TEMPORAL_NAMESPACE_RETENTION)"
  status=0
  out=$(temporal operator namespace create --namespace "$TEMPORAL_NAMESPACE" \
    --retention "$TEMPORAL_NAMESPACE_RETENTION" \
    --description "Default namespace for Temporal Server." 2>&1) || status=$?
  if [ -n "$out" ]; then printf '%s\n' "$out"; fi
  if [ "$status" -eq 0 ]; then return; fi
  case "$out" in
    *"Namespace \"$TEMPORAL_NAMESPACE\" already exists"*)
      echo "temporal-init: namespace $TEMPORAL_NAMESPACE already exists; leaving it unchanged"
      ;;
    *)
      echo "temporal-init: creating namespace $TEMPORAL_NAMESPACE failed" >&2
      exit "$status"
      ;;
  esac
}

require_int TEMPORAL_INIT_TRIES "$tries" 1
require_int TEMPORAL_INIT_SLEEP "$pause" 0
wait_for_server

if namespace_exists; then
  echo "temporal-init: namespace $TEMPORAL_NAMESPACE already exists; leaving it unchanged"
else
  create_namespace
fi

echo "temporal-init: namespace $TEMPORAL_NAMESPACE is ready"
