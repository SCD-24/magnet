#!/usr/bin/env bash
# Kind smoke check for the Temporal frontend mTLS and authorizer (#906, #946): a client with a certificate from
# the CA the frontend trusts completes the handshake, one without a certificate or in plaintext is refused, the
# Magnet authorizer (infra/temporal-server, enforce mode) lets each platform client do only what its policy
# lists, and the platform's own Temporal clients (task-scheduler, agent-runtime, agent-worker) do not crash-loop.
# Uses the admin-tools pod of the Temporal subchart as the CLI. Its default target is the internal frontend
# (internode certificate, no Magnet authorizer), so every public-frontend call below overrides the address,
# the server name and the client certificate; the service certificates are the <release>-<svc>-tls Secrets.
# Usage: deploy/ci/check-temporal-tls.sh   (env: NAMESPACE, default magnet)
# Needs: kubectl with access to the cluster, jq, base64.
set -euo pipefail

ns=${NAMESPACE:-magnet}
tools=deploy/temporal-admintools
fe_addr=temporal-frontend:7233
fe_name=temporal-frontend

kubectl -n "$ns" rollout status "$tools" --timeout=120s
kubectl -n "$ns" rollout status deploy/temporal-internal-frontend --timeout=120s

# Client certificates and the CA, copied from the services' own <release>-<svc>-tls Secrets into the pod
# (kubectl exec -i, never printed): the smoke CA signed them and the frontend certificate.
certs=/tmp/magnet-check
kubectl -n "$ns" exec "$tools" -- mkdir -p "$certs"
put_secret() { # <svc> <secret key> <file in the pod>
  kubectl -n "$ns" get secret "magnet-$1-tls" -o json | jq -er --arg k "$2" '.data[$k]' | base64 -d |
    kubectl -n "$ns" exec -i "$tools" -- sh -c "cat > '$3'"
}
for svc in agent-runtime policy-guard task-scheduler platform-api; do
  put_secret "$svc" tls.crt "$certs/$svc.crt"
  put_secret "$svc" tls.key "$certs/$svc.key"
done
put_secret agent-runtime bundle.pem "$certs/ca.crt"

# The temporal CLI as <svc> against the PUBLIC frontend (the pod's own env targets the internal frontend).
tctl() { # <svc> <temporal args...>
  local svc=$1
  shift
  kubectl -n "$ns" exec "$tools" -- env \
    TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" TEMPORAL_TLS=true \
    TEMPORAL_TLS_SERVER_NAME="$fe_name" TEMPORAL_TLS_SERVER_CA_CERT_PATH="$certs/ca.crt" \
    TEMPORAL_TLS_CLIENT_CERT_PATH="$certs/$svc.crt" TEMPORAL_TLS_CLIENT_KEY_PATH="$certs/$svc.key" \
    temporal "$@" 2>&1
}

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
# An authorizer denial: the frontend answered (TLS was fine) with PermissionDenied "Request unauthorized.".
denied() { # <label> <output>
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    ! grep -qiE 'PermissionDenied|permission denied|unauthorized' <<<"$2"; then
    echo "::error::$1: expected a PermissionDenied from the authorizer, got: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}
# An allowed call: whatever the outcome, it must not be an authorizer denial (the smoke cluster may not have
# the namespace or any workflow, so a not-found answer is fine).
not_denied() { # <label> <output>
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    grep -qiE 'PermissionDenied|permission denied|unauthorized|certificate|handshake|unavailable' <<<"$2"; then
    echo "::error::$1: expected the call to pass the authorizer, got: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}

# 1. Handshake with a client certificate (a health call is open to every certificate that chains to the CA),
#    and the internal frontend with the pod's own internode certificate (admin tools, namespace job).
out=$(tctl agent-runtime operator cluster health) || {
  echo "::error::temporal operator cluster health with the agent-runtime certificate failed: ${out}"
  exit 1
}
echo "ok   handshake with a client certificate (${out:0:200})"
out=$(kubectl -n "$ns" exec "$tools" -- temporal operator cluster health 2>&1) || {
  echo "::error::the admin tools could not reach the internal frontend: ${out}"
  exit 1
}
echo "ok   admin tools on the internal frontend (${out:0:200})"

# 2. The same call without the client certificate must be refused (requireClientAuth).
if out=$(kubectl -n "$ns" exec "$tools" -- env \
  TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" TEMPORAL_TLS=true \
  TEMPORAL_TLS_SERVER_NAME="$fe_name" TEMPORAL_TLS_SERVER_CA_CERT_PATH="$certs/ca.crt" \
  temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a client without a certificate: ${out}"
  exit 1
fi
refused "a client without a certificate is refused" "$out"

# 3. Plaintext must not work either: every TLS variable removed (the CLI turns TLS on when any is set) and
#    TEMPORAL_TLS=false.
if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_SERVER_CA_CERT_PATH -u TEMPORAL_TLS_SERVER_NAME \
  -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH TEMPORAL_TLS=false \
  TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a plaintext client: ${out}"
  exit 1
fi
refused "a plaintext client is refused" "$out"

# 3b. The Magnet authorizer (enforce mode; infra/temporal-server/authz/policy.go).
#     policy-guard may only signal: listing workflows is denied. platform-api is not a Temporal client at all:
#     its certificate chains to the CA, so it passes TLS, and every non-health call is denied.
out=$(tctl policy-guard workflow list --namespace default) && out="exit 0: $out"
denied "policy-guard may not list workflows" "$out"
out=$(tctl platform-api workflow list --namespace default) && out="exit 0: $out"
denied "a non-client service certificate may not list workflows" "$out"
out=$(tctl platform-api workflow start --namespace default --task-queue x --type x --workflow-id authz-smoke) && out="exit 0: $out"
denied "a non-client service certificate may not start workflows" "$out"
#     task-scheduler only starts workflows: terminating and namespace updates are denied.
out=$(tctl task-scheduler workflow terminate --namespace default --workflow-id authz-smoke --reason smoke) && out="exit 0: $out"
denied "task-scheduler may not terminate workflows" "$out"
#     agent-runtime is a worker (Writer on default) but never a namespace administrator.
out=$(tctl agent-runtime operator namespace update --namespace default --description smoke) && out="exit 0: $out"
denied "agent-runtime may not update the namespace" "$out"
out=$(tctl agent-runtime workflow list --namespace default) || true
not_denied "agent-runtime may list workflows in the default namespace" "$out"
out=$(tctl task-scheduler workflow start --namespace default --task-queue authz-smoke --type authz-smoke --workflow-id authz-smoke-allowed) || true
not_denied "task-scheduler may start workflows" "$out"

# 4. task-scheduler, agent-runtime and agent-worker connect to Temporal on start-up (Connection.connect
#    throws and the process exits otherwise), so a crash loop means the handshake with their own <svc>-tls
#    certificate failed. Restarts while the in-cluster Temporal and its `default` namespace came up during
#    the install are expected; the client must now be Ready and not restart again.
restarts_of() { # <svc>
  kubectl -n "$ns" get pods -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=$1" -o json |
    jq '[.items[].status.containerStatuses[]?.restartCount] | add // -1'
}
for svc in task-scheduler agent-runtime agent-worker; do
  kubectl -n "$ns" wait --for=condition=Ready pod -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=${svc}" --timeout=120s
  before=$(restarts_of "$svc")
  sleep 30
  after=$(restarts_of "$svc")
  if [ "$before" = -1 ] || [ "$after" != "$before" ]; then
    echo "::error::${svc}: restartCount ${before} -> ${after} in 30s (-1 = no pod found); see its logs for the Temporal connection error"
    kubectl -n "$ns" logs -l "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=${svc}" --tail=50 --previous || true
    exit 1
  fi
  echo "ok   ${svc}: Ready, no restart in 30s"
done
