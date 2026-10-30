#!/bin/sh
# DEV ONLY: Compose `spire-bootstrap` one-shot. Registers agent-worker as a workload of
# spire-agent, giving it the SPIFFE ID spire-agent's authorized_delegates names, so it may call
# the Delegated Identity API. Idempotent: an existing entry is left alone.
set -eu

SOCKET=/tmp/spire-server/private/api.sock
AGENT_ID=spiffe://magnet.local/spire/agent/x509pop/spire-agent
WORKER_ID=spiffe://magnet.local/agent-worker
WORKER_SELECTOR=docker:label:com.docker.compose.service:agent-worker

if spire-server entry show -socketPath "$SOCKET" -spiffeID "$WORKER_ID" | grep -q "$WORKER_ID"; then
  echo "spire-bootstrap: $WORKER_ID already registered"
  exit 0
fi
spire-server entry create -socketPath "$SOCKET" -parentID "$AGENT_ID" \
  -spiffeID "$WORKER_ID" -selector "$WORKER_SELECTOR"
echo "spire-bootstrap: registered $WORKER_ID"
