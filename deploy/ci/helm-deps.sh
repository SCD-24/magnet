#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

chart=deploy/helm/magnet
helm_bin=${HELM:-helm}

urls=$(sed -nE "s/^[[:space:]-]*repository:[[:space:]]*[\"']?(https?:\/\/[^\"'[:space:]]+)[\"']?[[:space:]]*$/\1/p" \
  "$chart/Chart.yaml" | sort -u)

while IFS= read -r url; do
  [ -n "$url" ] || continue
  name=$(sed -E 's#^[a-z]+://##; s#/+$##; s#[^A-Za-z0-9]+#-#g' <<<"$url")
  "$helm_bin" repo add --force-update "$name" "$url"
done <<<"$urls"

"$helm_bin" dependency build "$chart"
