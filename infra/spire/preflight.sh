#!/bin/sh
set -eu

MODE=${1:-}
case "$MODE" in
  server) CA=/run/spire/server/upstream/ca.crt ;;
  *) CA=/run/spire/dev-ca.crt ;;
esac

pem_bodies() {
  awk '/-----BEGIN/ { b = ""; next } /-----END/ { print b; next } { b = b $0 }'
}

log() { echo "spire-preflight ($1): $2"; }
keep() { log "$MODE" "kept: $1"; exit 0; }

sock_state() {
  err=$(socat -u /dev/null "UNIX-CONNECT:$1" 2>&1) && { echo live; return; }
  case "$err" in
    *"No such file"*|*"Connection refused"*) echo dead ;;
    *) echo unknown ;;
  esac
}

wipe() {
  case $(sock_state "$2") in
    live) keep "stored state is stale but $3 is running on this volume (socket $2); not wiping" ;;
    dead) ;;
    *) keep "stored state is stale but cannot tell whether $3 is running (socket $2); not wiping" ;;
  esac
  find "$1" -mindepth 1 -delete
}

[ -r "$CA" ] || keep "warning: cannot read $CA; left as is"
ca_body=$(pem_bodies < "$CA") || keep "warning: cannot parse $CA; left as is"
[ -n "$ca_body" ] || keep "warning: no certificate in $CA; left as is"

case "$MODE" in
  server)
    DATA=/var/lib/spire/server
    DB=$DATA/datastore.sqlite3
    if [ ! -e "$DB" ]; then
      keep "no datastore yet"
    fi
    printf '%s' "$ca_body" | base64 -d > /dev/null 2>&1 ||
      keep "warning: cannot decode $CA; left as is"
    ca_hex=$(printf '%s' "$ca_body" | base64 -d | od -An -v -tx1 | tr -d ' \n')
    [ -n "$ca_hex" ] || keep "warning: cannot decode $CA; left as is"
    rows=$(sqlite3 -readonly "$DB" "SELECT lower(hex(data)) FROM bundles" 2>/dev/null) ||
      keep "warning: cannot read $DB; left as is"
    [ -n "$rows" ] || keep "warning: no bundle row in $DB; left as is"
    bundle_hex=$(printf '%s' "$rows" | tr -d '\n')
    case "$bundle_hex" in
      *"$ca_hex"*) keep "stored bundle contains the dev CA" ;;
      *)
        find "$DATA" -mindepth 1 -delete
        log server "reset: stored bundle lacks the dev CA; wiped datastore and keys"
        ;;
    esac
    ;;
  agent)
    DATA=/opt/spire/data/agent
    STATE=$DATA/agent-data.json
    SOCK=/run/spire/agent/admin/admin.sock
    if [ ! -e "$STATE" ]; then
      keep "no cached state"
    fi
    grep -q '"bundle":\[' "$STATE" || keep "warning: no bundle in $STATE; left as is"
    elems=$(sed -n 's/.*"bundle":\[\([^]]*\)\].*/\1/p' "$STATE" | tr ',"' '  ') ||
      keep "warning: cannot read $STATE; left as is"
    [ -n "$(echo $elems)" ] || keep "warning: empty bundle in $STATE; left as is"
    decoded=
    for pem in $elems; do
      one=$(printf '%s' "$pem" | base64 -d 2>/dev/null) ||
        keep "warning: cannot decode a cached bundle element; left as is"
      decoded="$decoded$one
"
    done
    cached=$(printf '%s' "$decoded" | pem_bodies)
    [ -n "$cached" ] || keep "warning: no certificate in cached bundle; left as is"
    if printf '%s\n' "$cached" | grep -qxF "$ca_body"; then
      keep "cached bundle contains the dev CA"
    fi
    wipe "$DATA" "$SOCK" spire-agent
    log agent "reset: cached bundle lacks the dev CA; wiped cached state"
    ;;
  *)
    echo "usage: preflight.sh server|agent" >&2
    exit 2
    ;;
esac
