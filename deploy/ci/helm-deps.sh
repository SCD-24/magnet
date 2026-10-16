#!/usr/bin/env bash
# Registers every HTTP(S) Helm repository referenced by deploy/helm/magnet/Chart.yaml, then builds
# the chart dependencies (helm dependency build needs a repository definition for each such URL;
# oci:// and file:// dependencies are resolved by helm dependency build itself).
# Usage: deploy/ci/helm-deps.sh
# Env: HELM (binary name).
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

chart=deploy/helm/magnet
helm_bin=${HELM:-helm}

urls=$(sed -nE "s/^[[:space:]-]*repository:[[:space:]]*[\"']?(https?:\/\/[^\"'[:space:]]+)[\"']?[[:space:]]*$/\1/p" \
  "$chart/Chart.yaml" | sort -u)

while IFS= read -r url; do
  [ -n "$url" ] || continue
  # Stable name from the URL: strip scheme, replace non-alphanumerics with '-'.
  name=$(sed -E 's#^[a-z]+://##; s#/+$##; s#[^A-Za-z0-9]+#-#g' <<<"$url")
  "$helm_bin" repo add --force-update "$name" "$url"
done <<<"$urls"

"$helm_bin" dependency build "$chart"
