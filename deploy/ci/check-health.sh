#!/usr/bin/env bash
# Port-forwards every Kubernetes-enabled service of the installed chart and requires its
# healthPath (deploy/services.yaml) to answer HTTP 200. model-gateway is asserted explicitly
# against /healthz. Usage: deploy/ci/check-health.sh   (env: NAMESPACE, default magnet)
# Needs: kubectl with access to the cluster, curl, node + `pnpm install` (yaml package).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"
ns=${NAMESPACE:-magnet}

rows=$(node --input-type=module - <<'JS'
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const manifest = parse(readFileSync('deploy/services.yaml', 'utf8'));
const values = parse(readFileSync('deploy/helm/magnet/values.yaml', 'utf8'));
for (const s of manifest.services) {
  if (!s.deploy?.kubernetes) continue;
  if (values.services?.[s.name]?.enabled === false) continue;
  console.log([s.name, s.ports.http, s.healthPath].join('\t'));
}
JS
)

if ! awk -F'\t' '$1 == "model-gateway" && $3 == "/healthz" { found = 1 } END { exit !found }' <<<"$rows"; then
  echo '::error::model-gateway must be enabled with healthPath /healthz'
  exit 1
fi

failed=0
while IFS=$'\t' read -r name port path; do
  kubectl port-forward -n "$ns" "svc/${name}" "${port}:${port}" >/dev/null 2>&1 &
  pf=$!
  code=000
  for _ in $(seq 1 30); do
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}${path}" || true)
    [ "$code" != 200 ] || break
    sleep 1
  done
  kill "$pf" 2>/dev/null || true
  wait "$pf" 2>/dev/null || true
  if [ "$code" = 200 ]; then
    echo "ok   ${name} ${path} -> 200"
  else
    echo "::error::${name} ${path} -> ${code}"
    failed=1
  fi
done <<<"$rows"

exit "$failed"
