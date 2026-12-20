#!/bin/sh
set -eu
f="${MAGNET_ERASURE_PENDING:-/rendered/erasure-pending}"
if [ -e "$f" ] || [ -L "$f" ]; then
  n=$(grep -c . "$f" 2> /dev/null || true)
  echo "erasure-guard: $f exists: ${n:-0} completed erasure(s) have not been re-applied to the restored data. The proxy stays down. Erase those accounts again, then delete deploy/rendered/erasure-pending on the host (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 6
fi
echo "erasure-guard: no pending erasures"
