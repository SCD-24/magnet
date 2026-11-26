#!/usr/bin/env bash
# Kind smoke check for the Temporal frontend mTLS (#906): a client with a certificate from the CA the
# frontend trusts completes the handshake, one without a certificate is refused, and the platform's own
# Temporal clients (task-scheduler, agent-runtime) did not crash-loop on their connection.
# Uses the admin-tools pod of the Temporal subchart: its env already carries the frontend client
# certificate (TEMPORAL_TLS_CLIENT_CERT_PATH / _KEY_PATH), the server CA and the server name.
# Usage: deploy/ci/check-temporal-tls.sh   (env: NAMESPACE, default magnet)
# Needs: kubectl with access to the cluster, jq.
set -euo pipefail

ns=${NAMESPACE:-magnet}
tools=deploy/temporal-admintools

kubectl -n "$ns" rollout status "$tools" --timeout=120s

# 1. Handshake with a client certificate.
out=$(kubectl -n "$ns" exec "$tools" -- temporal operator cluster health 2>&1) || {
  echo "::error::temporal operator cluster health with a client certificate failed: ${out}"
  exit 1
}
echo "ok   handshake with a client certificate: ${out}"

# A refusal only counts when the CLI ran and the failure is a connection/TLS one: a usage error, a missing
# binary or a changed flag must not pass as "refused".
refused() { # <label> <output>
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    ! grep -qiE 'certificate required|bad certificate|unavailable|handshake|server preface|connection (reset|closed|refused)|EOF|frame|http2' <<<"$2"; then
    echo "::error::$1: failed, but not with a connection or TLS error: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}

# 2. The same call without the client certificate must be refused (requireClientAuth).
if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH \
  temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a client without a certificate: ${out}"
  exit 1
fi
refused "a client without a certificate is refused" "$out"

# 3. Plaintext must not work either: every TLS variable removed (the CLI turns TLS on when any is set) and
#    TEMPORAL_TLS=false.
if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_SERVER_CA_CERT_PATH -u TEMPORAL_TLS_SERVER_NAME \
  -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH TEMPORAL_TLS=false \
  temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a plaintext client: ${out}"
  exit 1
fi
refused "a plaintext client is refused" "$out"

# 4. task-scheduler and agent-runtime connect to Temporal on start-up (Connection.connect throws and the
#    process exits otherwise), so a restart means the handshake with their own <svc>-tls certificate failed.
#    agent-worker is health-only in kind (no model gateway) and never connects, so it is not checked.
for svc in task-scheduler agent-runtime; do
  kubectl -n "$ns" wait --for=condition=Ready pod -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=${svc}" --timeout=120s
  restarts=$(kubectl -n "$ns" get pods -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=${svc}" -o json |
    jq '[.items[].status.containerStatuses[]?.restartCount] | add // -1')
  if [ "$restarts" != 0 ]; then
    echo "::error::${svc}: restartCount ${restarts} (-1 = no pod found); see its logs for the Temporal connection error"
    kubectl -n "$ns" logs -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=${svc}" --tail=50 --previous || true
    exit 1
  fi
  echo "ok   ${svc}: no restarts"
done
