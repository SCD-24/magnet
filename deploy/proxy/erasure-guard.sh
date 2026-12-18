#!/bin/sh
# One-shot gate of deploy/compose/proxy.yml (#179, D4). Runs in alpine with deploy/rendered mounted read-only at
# /rendered (MAGNET_ERASURE_PENDING overrides the path, for tests).
# deploy/backup/restore.sh writes deploy/rendered/erasure-pending when the erasure ledger lists erasures that the
# restored data may hold again. While that file exists the proxy does not start, so no user reaches the restored
# data from outside before those accounts are erased again. It holds back the proxy ONLY: every other service (for example
# task-scheduler, agent-runtime, agent-worker, channel-gateway, connector-runner, computer-runtime, oauth-broker) does
# not wait for it (#179 follow-up), so the operator re-erases before starting them. Exit 0: no pending erasures. Exit 6: the file exists (even empty).
set -eu
f="${MAGNET_ERASURE_PENDING:-/rendered/erasure-pending}" # the override is for tests
if [ -e "$f" ] || [ -L "$f" ]; then
  n=$(grep -c . "$f" 2> /dev/null || true)
  echo "erasure-guard: $f exists: ${n:-0} completed erasure(s) have not been re-applied to the restored data. The proxy stays down. Erase those accounts again, then delete deploy/rendered/erasure-pending on the host (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 6
fi
echo "erasure-guard: no pending erasures"
