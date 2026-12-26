#!/usr/bin/env bash
set -euo pipefail

ns=${NAMESPACE:-magnet}
tools=deploy/temporal-admintools
fe_addr=temporal-frontend:7233
fe_name=temporal-frontend

kubectl -n "$ns" rollout status "$tools" --timeout=120s
kubectl -n "$ns" rollout status deploy/temporal-internal-frontend --timeout=120s

certs=/tmp/magnet-check
kubectl -n "$ns" exec "$tools" -- mkdir -p "$certs"
put_secret() {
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

tctl() {
  local svc=$1
  shift
  kubectl -n "$ns" exec "$tools" -- env \
    TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" TEMPORAL_TLS=true \
    TEMPORAL_TLS_SERVER_NAME="$fe_name" TEMPORAL_TLS_SERVER_CA_CERT_PATH="$certs/ca.crt" \
    TEMPORAL_TLS_CLIENT_CERT_PATH="$certs/$svc.crt" TEMPORAL_TLS_CLIENT_KEY_PATH="$certs/$svc.key" \
    temporal "$@" 2>&1
}

refused() {
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    ! grep -qiE 'certificate required|requires (TLS|client certificate)|bad certificate|unavailable|handshake|server preface|connection (reset|closed|refused)|EOF|frame|http2' <<<"$2"; then
    echo "::error::$1: failed, but not with a connection or TLS error: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}
denied() {
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    ! grep -qiE 'PermissionDenied|permission denied|unauthorized' <<<"$2"; then
    echo "::error::$1: expected a PermissionDenied from the authorizer, got: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}
not_denied() {
  if grep -qiE 'unknown (flag|command)|executable file not found|command not found|no such file|usage:' <<<"$2" ||
    grep -qiE 'PermissionDenied|permission denied|unauthorized|certificate|handshake|unavailable' <<<"$2"; then
    echo "::error::$1: expected the call to pass the authorizer, got: $2"
    exit 1
  fi
  echo "ok   $1 (${2:0:200})"
}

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

if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH \
  -u TEMPORAL_TLS_CLIENT_CERT_DATA -u TEMPORAL_TLS_CLIENT_KEY_DATA \
  TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" TEMPORAL_TLS=true \
  TEMPORAL_TLS_SERVER_NAME="$fe_name" TEMPORAL_TLS_SERVER_CA_CERT_PATH="$certs/ca.crt" \
  temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a client without a certificate: ${out}"
  exit 1
fi
refused "a client without a certificate is refused" "$out"

if out=$(kubectl -n "$ns" exec "$tools" -- env -u TEMPORAL_TLS_SERVER_CA_CERT_PATH -u TEMPORAL_TLS_SERVER_NAME \
  -u TEMPORAL_TLS_CLIENT_CERT_PATH -u TEMPORAL_TLS_CLIENT_KEY_PATH TEMPORAL_TLS=false \
  TEMPORAL_ADDRESS="$fe_addr" TEMPORAL_CLI_ADDRESS="$fe_addr" temporal operator cluster health 2>&1); then
  echo "::error::the Temporal frontend answered a plaintext client: ${out}"
  exit 1
fi
refused "a plaintext client is refused" "$out"

out=$(tctl policy-guard workflow list --namespace default) && out="exit 0: $out"
denied "policy-guard may not list workflows" "$out"
out=$(tctl platform-api workflow list --namespace default) && out="exit 0: $out"
denied "a non-client service certificate may not list workflows" "$out"
out=$(tctl platform-api workflow start --namespace default --task-queue x --type x --workflow-id authz-smoke) && out="exit 0: $out"
denied "a non-client service certificate may not start workflows" "$out"
out=$(tctl task-scheduler workflow terminate --namespace default --workflow-id authz-smoke --reason smoke) && out="exit 0: $out"
denied "task-scheduler may not terminate workflows" "$out"
out=$(tctl agent-runtime operator namespace update --namespace default --description smoke) && out="exit 0: $out"
denied "agent-runtime may not update the namespace" "$out"
out=$(tctl agent-runtime workflow list --namespace default) || true
not_denied "agent-runtime may list workflows in the default namespace" "$out"
out=$(tctl task-scheduler workflow start --namespace default --task-queue authz-smoke --type authz-smoke --workflow-id authz-smoke-allowed) || true
not_denied "task-scheduler may start workflows" "$out"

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
  kubectl -n "$ns" logs "job/$job" -c create-namespace-0 --tail=50 || true
  exit 1
fi
ns_done=$(kubectl -n "$ns" get "job/$job" -o json | jq -er '.status.completionTime | fromdateiso8601')
echo "ok   ${job} completed at $(date -u -d "@$ns_done" +%FT%TZ)"
fe_ready=$(kubectl -n "$ns" get pods -l app.kubernetes.io/instance=magnet,app.kubernetes.io/name=temporal,app.kubernetes.io/component=frontend -o json |
  jq -r '[.items[].status.conditions[]? | select(.type == "Ready" and .status == "True")
    | .lastTransitionTime | fromdateiso8601] | min // empty')
if [ -z "$fe_ready" ]; then
  echo "::error::no temporal-frontend pod is Ready in namespace ${ns}"
  exit 1
fi
echo "ok   ${fe_name} Ready since $(date -u -d "@$fe_ready" +%FT%TZ)"
reachable=$((fe_ready > ns_done ? fe_ready : ns_done))

grace=20
min_uptime=90
window=30
clients=(task-scheduler agent-runtime agent-worker)
sel() { echo "app.kubernetes.io/instance=magnet,app.kubernetes.io/name=$1"; }
containers_of() {
  kubectl -n "$ns" get pods -l "$(sel "$1")" -o json | jq -r --arg c "$1" '
    .items[] | .metadata.name as $pod | .status.containerStatuses[]? | select(.name == $c)
    | [$pod, (.containerID // "-"), (.ready | tostring),
       (if .state.running.startedAt then (.state.running.startedAt | fromdateiso8601) else "-" end),
       (if .lastState.terminated.finishedAt then (.lastState.terminated.finishedAt | fromdateiso8601) else 0 end),
       (.lastState.terminated.reason // "-")] | @tsv'
}
fail_client() {
  echo "::error::$1: $2; see its logs for the Temporal connection error"
  kubectl -n "$ns" logs -l "$(sel "$1")" --tail=50 --previous || true
  kubectl -n "$ns" logs -l "$(sel "$1")" --tail=50 || true
  exit 1
}
check_client() {
  local pod ready started finished reason
  [ -n "$2" ] || fail_client "$1" "no pod found"
  while IFS=$'\t' read -r pod _ ready started finished reason; do
    if [ "$finished" -gt $((reachable + grace)) ]; then
      fail_client "$1" "${pod} ended (${reason}) at $(date -u -d "@$finished" +%FT%TZ), more than ${grace}s after ${job} completed and ${fe_name} was Ready"
    fi
    if [ "$ready" != true ] || [ "$started" = - ]; then
      fail_client "$1" "${pod} is not running and Ready"
    fi
  done <<<"$2"
}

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

for svc in "${clients[@]}"; do
  lines=$(containers_of "$svc")
  check_client "$svc" "$lines"
  if [ "$(cut -f1,2 <<<"$lines" | sort)" != "${first[$svc]}" ]; then
    fail_client "$svc" "its container changed while watched: $(tr '\n\t' '; ' <<<"${first[$svc]}") -> $(cut -f1,2 <<<"$lines" | tr '\n\t' '; ')"
  fi
  echo "ok   ${svc}: same container Ready for at least ${min_uptime}s, none ended more than ${grace}s after ${job} completed and ${fe_name} was Ready"
done
