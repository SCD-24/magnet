#!/bin/sh
# DEV ONLY: wipe SPIRE state left in a volume from before the dev CA was its root, so `up`
# recovers without deleting volumes by hand. Usage: preflight.sh server|agent. Logs one line
# per decision.
#
# Fail safe: state is wiped only when staleness is proven (a bundle read successfully that lacks
# the dev CA). Any read or parse error or a missing dev CA file keeps the data, logs one
# warning, and exits 0 so the server and agent still start.
#
# server: runs in spire-server's own entrypoint (docker-compose.yml) before it execs
#   spire-server, so no other process holds the volume. The server reuses its stored CA and keys
#   over the configured UpstreamAuthority, so a datastore whose trust bundle lacks the dev CA
#   (e.g. minted self-signed) is wiped and the server mints a new CA under the dev CA.
# agent: the one-shot `spire-agent-preflight` runs before spire-agent. A cached bundle beats
#   trust_bundle_path, so a cache whose bundle lacks the dev CA is wiped and the agent
#   re-attests; nothing is wiped while an agent is running on the volume. A cache that trusts
#   the dev CA but is unknown to a reset server needs nothing here: the agent drops its SVID on
#   PermissionDenied, exits, and re-attests on restart (restart: on-failure).
set -eu

MODE=${1:-}
case "$MODE" in
  # The dev CA spire-server already mounts for its UpstreamAuthority.
  server) CA=/run/spire/server/upstream/ca.crt ;;
  *) CA=/run/spire/dev-ca.crt ;;
esac

# Base64 body of each PEM certificate on stdin, one per line (line wrapping removed).
pem_bodies() {
  awk '/-----BEGIN/ { b = ""; next } /-----END/ { print b; next } { b = b $0 }'
}

log() { echo "spire-preflight ($1): $2"; }
# Keep everything and let the service start: used for every case that is not proven stale.
keep() { log "$MODE" "kept: $1"; exit 0; }

# live, dead, or unknown for the unix socket $1. A refused connection or a missing socket
# file means no process listens; anything else (e.g. permission denied) is unknown.
sock_state() {
  err=$(socat -u /dev/null "UNIX-CONNECT:$1" 2>&1) && { echo live; return; }
  case "$err" in
    *"No such file"*|*"Connection refused"*) echo dead ;;
    *) echo unknown ;;
  esac
}

# Wipe $1's contents only when no process listens on socket $2; $3 names the process.
# Used by agent mode only: the server check runs inside spire-server's entrypoint.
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
    # The stored bundle is protobuf holding each root's DER verbatim, so compare as hex. Decode
    # once on its own first: in the pipeline below only tr's exit status is seen.
    printf '%s' "$ca_body" | base64 -d > /dev/null 2>&1 ||
      keep "warning: cannot decode $CA; left as is"
    ca_hex=$(printf '%s' "$ca_body" | base64 -d | od -An -v -tx1 | tr -d ' \n')
    [ -n "$ca_hex" ] || keep "warning: cannot decode $CA; left as is"
    # Run sqlite3 on its own so a read error (locked or corrupt datastore) is never mistaken
    # for "lacks the dev CA".
    rows=$(sqlite3 -readonly "$DB" "SELECT lower(hex(data)) FROM bundles" 2>/dev/null) ||
      keep "warning: cannot read $DB; left as is"
    # No bundle row is not proof of a stale bundle (a server may not have written one yet),
    # so only a bundle that was read and lacks the dev CA is stale.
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
    # agent-data.json: {"svid":[...],"bundle":["<base64 of PEM>",...],...} on one line.
    # The file has no trailing newline, so split with the shell rather than `read`.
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
