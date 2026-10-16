#!/usr/bin/env bash
# OpenTofu external data source: reads {host,key} JSON on stdin, prints {kubeconfig_b64}.
set -euo pipefail
input=$(cat)
host=$(jq -r .host <<<"$input")
keyfile=$(mktemp)
trap 'rm -f "$keyfile"' EXIT
jq -r .key <<<"$input" >"$keyfile"
chmod 600 "$keyfile"
for _ in $(seq 1 60); do
  if out=$(ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -i "$keyfile" "root@$host" cat /etc/rancher/k3s/k3s.yaml 2>/dev/null); then
    jq -n --arg k "$(printf '%s' "$out" | base64 | tr -d '\n')" '{kubeconfig_b64: $k}'
    exit 0
  fi
  sleep 10
done
echo "k3s kubeconfig not available" >&2
exit 1
