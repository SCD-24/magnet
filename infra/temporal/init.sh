#!/bin/sh
set -eu

: "${TEMPORAL_ADDRESS:?TEMPORAL_ADDRESS is required}"
: "${TEMPORAL_NAMESPACE:?TEMPORAL_NAMESPACE is required}"
: "${TEMPORAL_NAMESPACE_RETENTION:?TEMPORAL_NAMESPACE_RETENTION is required}"
tries="${TEMPORAL_INIT_TRIES:-60}"
pause="${TEMPORAL_INIT_SLEEP:-2}"

require_int() {
  case "$2" in
    '' | *[!0-9]*) ;;
    *) if [ "$2" -ge "$3" ]; then return; fi ;;
  esac
  echo "temporal-init: $1 must be an integer >= $3, got '$2'" >&2
  exit 1
}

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
