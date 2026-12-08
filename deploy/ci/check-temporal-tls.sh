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
# kubectl exec -i can exit 0 without delivering piped stdin (the WebSocket stream may close stdin before the
# data is written, kubernetes/kubernetes#112834), which leaves an empty file the CLI later rejects ("failed to
# find any PEM data"). So the Secret key must hold PEM data and every copy is checked by SHA-256 in the pod.
put_secret() { # <svc> <secret key> <file in the pod>
  local b64 want got try
  b64=$(kubectl -n "$ns" get secret "magnet-$1-tls" -o json | jq -r --arg k "$2" '.data[$k] // empty') || {
    echo "::error::cannot read Secret magnet-$1-tls in namespace ${ns}"
    exit 1
  }
  if [ -z "$b64" ] || [[ "$(base64 -d <<<"$b64")" != *"-----BEGIN "* ]]; then
    echo "::error::Secret magnet-$1-tls has no PEM data under key $2"
    exit 1
  fi
  want=$(base64 -d <<<"$b64" | sha256sum | cut -d' ' -f1)
  for try in 1 2 3; do
    base64 -d <<<"$b64" | kubectl -n "$ns" exec -i "$tools" -- sh -c "cat > '$3'"
    got=$(kubectl -n "$ns" exec "$tools" -- sha256sum "$3" | cut -d' ' -f1) || got=
    if [ "$got" = "$want" ]; then return 0; fi
    echo "     copy ${try} of magnet-$1-tls/$2 into the pod is incomplete, retrying"
  done
  echo "::error::could not copy magnet-$1-tls/$2 into the admin-tools pod intact in 3 tries"
  exit 1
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
    ! grep -qiE 'certificate required|requires (TLS|client certificate)|bad certificate|unavailable|handshake|server preface|connection (reset|closed|refused)|EOF|frame|http2' <<<"$2"; then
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

# 2. The same call without the client certificate must be refused (requireClientAuth). The pod's env carries
#    the internode client certificate (chained to the same CA), so it is removed, or the CLI would present it.
if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH \
  -u TEMPORAL_TLS_CLIENT_CERT_DATA -u TEMPORAL_TLS_CLIENT_KEY_DATA \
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
#    throws and the process exits otherwise), so a crash after namespace `default` exists means the
#    handshake with their own <svc>-tls certificate failed. They serve /healthz before they connect, so
#    Ready alone proves nothing, and restartCount only rises after the CrashLoopBackOff delay: the check
#    reads container identities and termination times instead.
# 4a. The subchart's namespace Job (temporal-namespace-<chart version>-<revision>, a plain Job) creates
#     `default`. Crashes before it completed are expected (workers refuse to start without the namespace).
job=$(kubectl -n "$ns" get jobs -l app.kubernetes.io/instance=magnet -o json |
  jq -r '[.items[] | select(.metadata.name | startswith("temporal-namespace-"))]
    | sort_by(.metadata.creationTimestamp) | last | .metadata.name // empty')
if [ -z "$job" ]; then
  echo "::error::no temporal-namespace-* Job in namespace ${ns}; the chart must create the Temporal namespace"
  exit 1
fi
if ! kubectl -n "$ns" wait --for=condition=complete "job/$job" --timeout=180s; then
  echo "::error::Job ${job} did not complete in 180s, so Temporal namespace default may not exist"
  kubectl -n "$ns" get "job/$job" -o jsonpath='{.status}' || true
  echo
  kubectl -n "$ns" logs "job/$job" -c create-default-namespace --tail=50 || true
  exit 1
fi
ns_done=$(kubectl -n "$ns" get "job/$job" -o json | jq -er '.status.completionTime | fromdateiso8601')
echo "ok   ${job} completed at $(date -u -d "@$ns_done" +%FT%TZ)"

# 4b. Timing. grace: a client that asked for the namespace just before the Job created it may still exit
#     on "namespace not found" until the frontend's namespace cache refreshes (10 s by default), plus 1 s
#     timestamp resolution; a client container that ends later than that failed for another reason.
#     min_uptime: every client container must have run this long by the end of the check. A client that
#     fails its handshake exits within seconds (Connection.connect gives up after its 10 s connectTimeout),
#     so 90 s also catches one that takes a minute to die. window: the least time between the two reads.
grace=20
min_uptime=90
window=30
clients=(task-scheduler agent-runtime agent-worker)
sel() { echo "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=$1"; }
# One TSV line per client container: pod, containerID, ready, running since (epoch, - if not running),
# last termination (epoch, 0 if none), its reason.
containers_of() { # <svc>
  kubectl -n "$ns" get pods -l "$(sel "$1")" -o json | jq -r --arg c "$1" '
    .items[] | .metadata.name as $pod | .status.containerStatuses[]? | select(.name == $c)
    | [$pod, (.containerID // "-"), (.ready | tostring),
       (if .state.running.startedAt then (.state.running.startedAt | fromdateiso8601) else "-" end),
       (if .lastState.terminated.finishedAt then (.lastState.terminated.finishedAt | fromdateiso8601) else 0 end),
       (.lastState.terminated.reason // "-")] | @tsv'
}
fail_client() { # <svc> <message>
  echo "::error::$1: $2; see its logs for the Temporal connection error"
  kubectl -n "$ns" logs -l "$(sel "$1")" --tail=50 --previous || true
  kubectl -n "$ns" logs -l "$(sel "$1")" --tail=50 || true
  exit 1
}
# Fails unless every container of <svc> is running and Ready and none ended after the namespace existed.
check_client() { # <svc> <containers_of output>
  local pod ready started finished reason
  [ -n "$2" ] || fail_client "$1" "no pod found"
  while IFS=$'\t' read -r pod _ ready started finished reason; do
    if [ "$finished" -gt $((ns_done + grace)) ]; then
      fail_client "$1" "${pod} ended (${reason}) at $(date -u -d "@$finished" +%FT%TZ), more than ${grace}s after ${job} completed"
    fi
    if [ "$ready" != true ] || [ "$started" = - ]; then
      fail_client "$1" "${pod} is not running and Ready"
    fi
  done <<<"$2"
}

# First read: Ready (the wait covers a 300 s CrashLoopBackOff left from a crash before the namespace
# existed), nothing ended after the namespace existed; remember the containers and when they started.
declare -A first
latest_start=0
for svc in "${clients[@]}"; do
  kubectl -n "$ns" wait --for=condition=Ready pod -l "$(sel "$svc")" --timeout=360s ||
    fail_client "$svc" "not Ready in 360s"
  lines=$(containers_of "$svc")
  check_client "$svc" "$lines"
  first[$svc]=$(cut -f1,2 <<<"$lines" | sort)
  while IFS=$'\t' read -r _ _ _ started _ _; do
    if [ "$started" -gt "$latest_start" ]; then latest_start=$started; fi
  done <<<"$lines"
done
now=$(date +%s)
until_ts=$((now + window))
if [ $((latest_start + min_uptime)) -gt "$until_ts" ]; then until_ts=$((latest_start + min_uptime)); fi
echo "     watching the clients for $((until_ts - now))s (each container must run ${min_uptime}s)"
sleep $((until_ts - now))

# Second read: the same containers (a restart, a back-off or a replaced pod changes the containerID), still
# Ready, and none ended after the namespace existed.
for svc in "${clients[@]}"; do
  lines=$(containers_of "$svc")
  check_client "$svc" "$lines"
  if [ "$(cut -f1,2 <<<"$lines" | sort)" != "${first[$svc]}" ]; then
    fail_client "$svc" "its container changed while watched: $(tr '\n\t' '; ' <<<"${first[$svc]}") -> $(cut -f1,2 <<<"$lines" | tr '\n\t' '; ')"
  fi
  echo "ok   ${svc}: same container Ready for at least ${min_uptime}s, none ended after ${job} completed"
done
