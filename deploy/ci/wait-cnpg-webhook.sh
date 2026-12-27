#!/usr/bin/env bash
set -euo pipefail

tries=60
for ((i = 1; i <= tries; i++)); do
  if out=$(kubectl create --dry-run=server --request-timeout=5s -f - 2>&1 <<'YAML'
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: webhook-probe
  namespace: default
spec:
  instances: 1
  storage:
    size: 1Gi
YAML
  ); then
    echo "ok   the API server reaches the CloudNativePG webhook (try ${i})"
    exit 0
  fi
  sleep 1
done
echo "::error::the API server could not create a dry-run CloudNativePG Cluster in ${tries} tries; last answer: ${out}"
exit 1
