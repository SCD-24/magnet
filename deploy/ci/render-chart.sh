#!/usr/bin/env bash
# Renders deploy/helm/magnet with every shipped overlay, validates each render with
# kubeconform and asserts no secret value is rendered (scripts/check-rendered-secrets.mjs).
# Also renders a long release name and asserts the cleanup hook object names stay within 63 chars, a
# 53-char release name (default + selfhost values) and asserts every release-prefixed name stays within
# 63 chars with resolvable Secret references, and release "magnet" and asserts the historical names.
# No overlay render may set MAGNET_INSECURE_DEV_AUTH on any Deployment, and a render that sets it in a
# service env must fail.
# Web origins: with an ingress host every env value on the localhost web origin (alone or with a path) is
# rendered on the ingress origin (values-saas), stays on localhost without ingress (default values), and
# operator-set values are rendered unchanged (one extra render with ingress on).
# Usage: deploy/ci/render-chart.sh [output-dir]
# Needs: helm (dependencies built via deploy/ci/helm-deps.sh), kubeconform, node + `pnpm install` (yaml package).
# Env: HELM, KUBECONFORM (binary names), SKIP_KUBECONFORM=1 to render + grep only.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

chart=deploy/helm/magnet
out=${1:-$(mktemp -d)}
helm_bin=${HELM:-helm}
kubeconform_bin=${KUBECONFORM:-kubeconform}
mkdir -p "$out"

# values-saas.yaml sets global.requireDigest, so every service in the generated values.yaml
# (and the migrator) needs a digest. Dummy digests are enough for rendering.
dummy="sha256:$(printf '0%.0s' $(seq 1 64))"
digest_args=()
while IFS= read -r name; do
  digest_args+=(--set "services.${name}.image.digest=${dummy}")
done < <(node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const values = parse(readFileSync('${chart}/values.yaml', 'utf8'));
for (const name of Object.keys(values.services)) console.log(name);
")
digest_args+=(--set "migrations.image.digest=${dummy}")

# <label>|<extra helm args>
# The overlays carry the placeholder Temporal server tag 0.0.0-dev, which the render refuses (#1025): CI sets one.
overlays=(
  'values|'
  'values-saas|-f ${chart}/values-saas.yaml --set temporal.server.image.tag=ci'
  'values-selfhost|-f ${chart}/values-selfhost.yaml --set temporal.server.image.tag=ci --set keycloak.externalUrl=https://sso.example.com/auth'
  'kind-values|-f ${chart}/ci/kind-values.yaml'
)

for entry in "${overlays[@]}"; do
  label=${entry%%|*}
  extra=${entry#*|}
  extra=${extra//\$\{chart\}/$chart}
  file="$out/${label}.yaml"
  args=()
  # shellcheck disable=SC2206 # intentional word splitting of the static overlay args
  [ -z "$extra" ] || args=($extra)
  [ "$label" != values-saas ] || args+=("${digest_args[@]}")

  echo "::group::render ${label}"
  "$helm_bin" template magnet "$chart" --namespace magnet "${args[@]}" >"$file"
  if [ -z "${SKIP_KUBECONFORM:-}" ]; then
    "$kubeconform_bin" -strict -summary -ignore-missing-schemas \
      -schema-location default \
      -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
      "$file"
  fi
  node scripts/check-rendered-secrets.mjs "$file"
  # No Deployment may carry MAGNET_INSECURE_DEV_AUTH: caller auth in Helm is always mTLS.
  node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const flagged = parseAllDocuments(readFileSync(process.argv[1], 'utf8'))
  .map((d) => d.toJS())
  .filter((d) => d?.kind === 'Deployment')
  .filter((d) =>
    (d.spec?.template?.spec?.containers ?? []).some((c) =>
      (c.env ?? []).some((e) => e.name === 'MAGNET_INSECURE_DEV_AUTH'),
    ),
  )
  .map((d) => d.metadata.name)
  .sort();
if (flagged.length > 0) {
  console.log('::error::MAGNET_INSECURE_DEV_AUTH set on Deployments [' + flagged.join(', ') + ']; expected none');
  process.exit(1);
}
" "$file"
  echo "::endgroup::"
done

# Setting MAGNET_INSECURE_DEV_AUTH in any service env must fail the render (default values, no overlay).
echo "::group::render insecure-dev-auth-rejected"
err="$out/insecure-dev-auth.err"
if "$helm_bin" template magnet "$chart" --namespace magnet \
  --set-string 'services.platform-api.env.MAGNET_INSECURE_DEV_AUTH=1' >/dev/null 2>"$err"; then
  echo "::error::render with services.platform-api.env.MAGNET_INSECURE_DEV_AUTH=1 succeeded; the chart must reject it"
  exit 1
fi
if ! grep -q 'MAGNET_INSECURE_DEV_AUTH is not allowed in Helm (service platform-api)' "$err"; then
  echo "::error::insecure-dev-auth render failed, but not because of the chart guard: $(cat "$err")"
  exit 1
fi
echo "::endgroup::"

# Long release names: the cleanup hook object names must stay within 63 chars and stay consistent.
# 50 chars is within Helm's 53-char release name limit.
long_name=magnet-release-name-that-is-fifty-characters-long1
if [ "${#long_name}" -lt 47 ] || [ "${#long_name}" -gt 53 ]; then
  echo "::error::long release name must be 47-53 chars, got ${#long_name}"
  exit 1
fi

echo "::group::render long-release-name"
"$helm_bin" template "$long_name" "$chart" --namespace magnet >"$out/long-release-name.yaml"
if [ -z "${SKIP_KUBECONFORM:-}" ]; then
  "$kubeconform_bin" -strict -summary -ignore-missing-schemas \
    -schema-location default \
    -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
    "$out/long-release-name.yaml"
fi
node scripts/check-rendered-secrets.mjs "$out/long-release-name.yaml"
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const maxName = 63; // DNS label limit
const docs = parseAllDocuments(readFileSync(process.argv[1], 'utf8'))
  .map((d) => d.toJS())
  .filter((d) => d?.metadata?.name?.endsWith('-uninstall-cleanup'));
const errors = [];
const kinds = docs.map((d) => d.kind).sort().join(',');
if (kinds !== 'Job,Role,RoleBinding,ServiceAccount') errors.push('unexpected kinds: ' + kinds);
const names = new Set(docs.map((d) => d.metadata.name));
for (const n of names) if (n.length > maxName) errors.push('name longer than ' + maxName + ': ' + n);
if (names.size !== 1) errors.push('names differ: ' + [...names].join(', '));
const name = docs[0]?.metadata.name;
const rb = docs.find((d) => d.kind === 'RoleBinding');
const job = docs.find((d) => d.kind === 'Job');
if (rb?.roleRef?.name !== name) errors.push('RoleBinding roleRef.name mismatch');
if (rb?.subjects?.[0]?.name !== name) errors.push('RoleBinding subjects[0].name mismatch');
if (job?.spec?.template?.spec?.serviceAccountName !== name) errors.push('Job serviceAccountName mismatch');
if (errors.length > 0) {
  console.log('::error::cleanup hook names: ' + errors.join('; '));
  process.exit(1);
}
" "$out/long-release-name.yaml"
echo "::endgroup::"

# Maximum-length (53 char) release name: every release-prefixed name must stay within 63 chars, never
# end in '-', and every Secret reference must resolve to a rendered ExternalSecret target.
max_name=magnet-release-name-that-is-exactly-fifty-three-chars
if [ "${#max_name}" -ne 53 ]; then
  echo "::error::max release name must be 53 chars, got ${#max_name}"
  exit 1
fi

for variant in 'max-release-name|' "max-release-name-selfhost|-f ${chart}/values-selfhost.yaml --set temporal.server.image.tag=ci --set keycloak.externalUrl=https://sso.example.com/auth"; do
  label=${variant%%|*}
  extra=${variant#*|}
  file="$out/${label}.yaml"
  args=()
  # shellcheck disable=SC2206 # intentional word splitting of the static overlay args
  [ -z "$extra" ] || args=($extra)
  echo "::group::render ${label}"
  "$helm_bin" template "$max_name" "$chart" --namespace magnet "${args[@]}" >"$file"
  if [ -z "${SKIP_KUBECONFORM:-}" ]; then
    "$kubeconform_bin" -strict -summary -ignore-missing-schemas \
      -schema-location default \
      -schema-location 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json' \
      "$file"
  fi
  node scripts/check-rendered-secrets.mjs "$file"
  node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const docs = parseAllDocuments(readFileSync(process.argv[1], 'utf8'))
  .map((d) => d.toJS())
  .filter((d) => d?.metadata?.name && d.metadata.labels?.['helm.sh/chart']?.startsWith('magnet-'));
const errors = [];
for (const d of docs) {
  const n = d.metadata.name;
  if (n.length > 63) errors.push('name longer than 63: ' + n);
  if (n.endsWith('-')) errors.push('name ends with hyphen: ' + n);
}
const targets = new Set(
  docs.filter((d) => d.kind === 'ExternalSecret').map((d) => d.spec?.target?.name),
);
const refs = [];
for (const d of docs.filter((x) => x.kind === 'Deployment' || x.kind === 'Job')) {
  const pod = d.spec?.template?.spec ?? {};
  for (const v of pod.volumes ?? []) if (v.secret?.secretName) refs.push([d, v.secret.secretName]);
  for (const c of [...(pod.initContainers ?? []), ...(pod.containers ?? [])]) {
    for (const e of c.env ?? []) {
      const ref = e.valueFrom?.secretKeyRef?.name;
      if (ref) refs.push([d, ref]);
    }
    for (const f of c.envFrom ?? []) if (f.secretRef?.name) refs.push([d, f.secretRef.name]);
  }
}
for (const [d, ref] of refs) {
  if (!targets.has(ref)) errors.push(d.kind + ' ' + d.metadata.name + ' references unknown secret ' + ref);
}
for (const d of docs.filter((x) => x.kind === 'Job')) {
  const n = d.metadata.name;
  const role = d.metadata.labels?.['app.kubernetes.io/name'];
  if (role === 'migrate' && !n.endsWith('-migrate')) errors.push('migrate Job name: ' + n);
  if (role === 'db-bootstrap' && !n.endsWith('-db-bootstrap')) errors.push('db-bootstrap Job name: ' + n);
}
if (errors.length > 0) {
  console.log('::error::release-scoped names: ' + errors.join('; '));
  process.exit(1);
}
" "$file"
  echo "::endgroup::"
done

# Default release name: the generated names must be exactly the historical ones. dbBootstrap is off in
# the default values, so enable it here to render the db-bootstrap Job and its hook ExternalSecret.
echo "::group::render default-release-names"
"$helm_bin" template magnet "$chart" --namespace magnet --set dbBootstrap.enabled=true \
  >"$out/default-release-names.yaml"
node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const names = new Set(
  parseAllDocuments(readFileSync(process.argv[1], 'utf8')).map((d) => d.toJS()?.metadata?.name),
);
const expected = [
  'magnet-migrate',
  'magnet-db-bootstrap',
  'magnet-migrate-env',
  'magnet-db-bootstrap-env',
  'magnet-platform-api-env',
  'magnet-uninstall-cleanup',
];
const missing = expected.filter((n) => !names.has(n));
if (missing.length > 0) {
  console.log('::error::missing expected object names: ' + missing.join(', '));
  process.exit(1);
}
" "$out/default-release-names.yaml"
echo "::endgroup::"

# check_env <render> <forbidden substring, or ''> <KEY=value>...: every container env entry named KEY in
# any rendered object (at least one) must equal value, and no env value may contain the substring.
check_env() {
  node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const [file, forbidden, ...pairs] = process.argv.slice(1);
const env = [];
const collect = (o) => {
  if (!o || typeof o !== 'object') return;
  for (const [k, v] of Object.entries(o)) {
    if (k === 'env' && Array.isArray(v)) env.push(...v);
    else collect(v);
  }
};
parseAllDocuments(readFileSync(file, 'utf8')).forEach((d) => collect(d.toJS()));
const errors = [];
if (forbidden) {
  for (const e of env) if (String(e.value ?? '').includes(forbidden)) errors.push(e.name + '=' + e.value);
}
for (const pair of pairs) {
  const sep = pair.indexOf('=');
  const [key, expected] = [pair.slice(0, sep), pair.slice(sep + 1)];
  const values = env.filter((e) => e.name === key).map((e) => e.value);
  if (values.length === 0) errors.push(key + ' not rendered');
  for (const v of values) if (v !== expected) errors.push(key + '=' + v + ' (expected ' + expected + ')');
}
if (errors.length > 0) {
  console.log('::error::' + file + ': ' + errors.join('; '));
  process.exit(1);
}
" "$@"
}

# The manifest default web origin (deploy/services.yaml) and the values-saas ingress origin.
local_origin=http://localhost:5173
callback_path=/oauth/callback
saas_origin=$(node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const { host, tls } = parse(readFileSync(process.argv[1], 'utf8')).ingress;
console.log((tls?.enabled ? 'https' : 'http') + '://' + host);
" "${chart}/values-saas.yaml")

echo "::group::web origins"
check_env "$out/values-saas.yaml" "${local_origin#http://}" "WEB_ORIGIN=${saas_origin}" \
  "WEB_APP_URL=${saas_origin}" "OAUTH_REDIRECT_URI=${saas_origin}${callback_path}"
check_env "$out/values.yaml" '' "WEB_ORIGIN=${local_origin}" "WEB_APP_URL=${local_origin}" \
  "OAUTH_REDIRECT_URI=${local_origin}${callback_path}"
echo "::endgroup::"

# Ingress on (no TLS) with operator-set values: an unrelated URL and a different localhost port stay as set.
override_host=override.magnet.example
operator_redirect=https://other.example/cb
other_port_url=http://localhost:51730/x
echo "::group::render web-origin-overrides"
"$helm_bin" template magnet "$chart" --namespace magnet \
  --set ingress.enabled=true --set-string "ingress.host=${override_host}" \
  --set-string "services.oauth-broker.env.OAUTH_REDIRECT_URI=${operator_redirect}" \
  --set-string "services.channel-gateway.env.WEB_APP_URL=${other_port_url}" \
  --set-string "services.agent-runtime.env.WEB_APP_URL=${other_port_url}" \
  >"$out/web-origin-overrides.yaml"
check_env "$out/web-origin-overrides.yaml" '' "WEB_ORIGIN=http://${override_host}" \
  "OAUTH_REDIRECT_URI=${operator_redirect}" "WEB_APP_URL=${other_port_url}"
echo "::endgroup::"

# Computer driver guard (#860, templates/validate-computer-driver.yaml). Every shipped overlay writes VM_DRIVER on
# computer-runtime. A production render (values-saas) must fail, with the guard's message, for each of G1-G5;
# the opt-out renders (allowNonVmTransport) must pass for G1 and G2 and must not cover G3-G5.
for label in values values-saas values-selfhost kind-values; do
  node --input-type=module -e "
import { readFileSync } from 'node:fs';
import { parseAllDocuments } from 'yaml';
const dep = parseAllDocuments(readFileSync(process.argv[1], 'utf8'))
  .map((d) => d.toJS())
  .find((d) => d?.kind === 'Deployment' && /(^|-)computer-runtime\$/.test(d.metadata.name));
const drivers = (dep?.spec?.template?.spec?.containers?.[0]?.env ?? []).filter((e) => e.name === 'VM_DRIVER');
if (drivers.length !== 1 || drivers[0].value !== 'fake') {
  console.log('::error::computer-runtime needs exactly one VM_DRIVER=fake in ' + process.argv[1] + ', got ' + JSON.stringify(drivers));
  process.exit(1);
}
" "$out/${label}.yaml"
done
saas_args=(-f "${chart}/values-saas.yaml" --set temporal.server.image.tag=ci "${digest_args[@]}")
expect_computer_failure() { # <name> <message fragment> <helm args...>
  local name=$1 fragment=$2
  shift 2
  echo "::group::render computer-guard-${name}-rejected"
  local errf="$out/computer-guard-${name}.err"
  if "$helm_bin" template magnet "$chart" --namespace magnet "${saas_args[@]}" "$@" >/dev/null 2>"$errf"; then
    echo "::error::computer guard ${name}: the render succeeded; the chart must reject it"
    exit 1
  fi
  if ! grep -qF -- "$fragment" "$errf"; then
    echo "::error::computer guard ${name}: the render failed, but not on the guard (expected '${fragment}'): $(cat "$errf")"
    exit 1
  fi
  echo "::endgroup::"
}
expect_computer_pass() { # <name> <helm args...>
  local name=$1
  shift
  echo "::group::render computer-guard-${name}"
  "$helm_bin" template magnet "$chart" --namespace magnet "${saas_args[@]}" "$@" >"$out/computer-guard-${name}.yaml"
  echo "::endgroup::"
}
tools_on=(--set-string services.agent-runtime.env.COMPUTER_VMS_AVAILABLE=true)
daemon_url=(--set-string services.computer-runtime.env.VM_DAEMON_URL_TEMPLATE=https://x:4231)
expect_computer_failure g1 'computer.vmDriver is fake' "${tools_on[@]}"
expect_computer_failure g1-platform-api 'computer.vmDriver is fake' \
  --set-string services.platform-api.env.COMPUTER_VMS_AVAILABLE=1
expect_computer_failure g2 'VM_DAEMON_URL_TEMPLATE is set' "${daemon_url[@]}"
expect_computer_failure g3-driver 'VM_DRIVER in secretEnv' \
  --set services.computer-runtime.secretEnv.VM_DRIVER.path=magnet/computer-runtime/vm --set services.computer-runtime.secretEnv.VM_DRIVER.key=k
expect_computer_failure g3-template 'VM_DAEMON_URL_TEMPLATE in secretEnv' \
  --set services.computer-runtime.secretEnv.VM_DAEMON_URL_TEMPLATE.path=magnet/computer-runtime/vm \
  --set services.computer-runtime.secretEnv.VM_DAEMON_URL_TEMPLATE.key=k
expect_computer_failure g3-tools 'COMPUTER_VMS_AVAILABLE in secretEnv' \
  --set services.agent-runtime.secretEnv.COMPUTER_VMS_AVAILABLE.path=magnet/computer-runtime/vm \
  --set services.agent-runtime.secretEnv.COMPUTER_VMS_AVAILABLE.key=k
expect_computer_failure g4 'set the driver only through computer.vmDriver' \
  --set-string services.computer-runtime.env.VM_DRIVER=firecracker --set computer.vmDriver=fake
# The schema rejects it first; --skip-schema-validation shows the template guard holds on its own.
expect_computer_failure g5-schema "must be one of 'fake', 'firecracker'" --set-string computer.vmDriver=cloud-hypervisor
expect_computer_failure g5 'it must be fake or firecracker' --skip-schema-validation --set-string computer.vmDriver=cloud-hypervisor
# G5 holds outside production too (values has no NODE_ENV=production).
echo "::group::render computer-guard-g5-default-values-rejected"
if "$helm_bin" template magnet "$chart" --namespace magnet --skip-schema-validation \
  --set-string computer.vmDriver=cloud-hypervisor >/dev/null 2>"$out/computer-guard-g5-default.err"; then
  echo "::error::computer guard g5: a non-production render with computer.vmDriver=cloud-hypervisor succeeded"
  exit 1
fi
grep -qF 'it must be fake or firecracker' "$out/computer-guard-g5-default.err" || {
  echo "::error::computer guard g5 (default values): not the guard: $(cat "$out/computer-guard-g5-default.err")"
  exit 1
}
echo "::endgroup::"
# The opt-out overrides G1 and G2 only.
optout=(--set computer.allowNonVmTransport=true)
expect_computer_pass g1-optout "${tools_on[@]}" "${optout[@]}"
expect_computer_pass g2-optout "${daemon_url[@]}" "${optout[@]}"
expect_computer_pass firecracker-daemon-url-optout --set computer.vmDriver=firecracker "${tools_on[@]}" "${daemon_url[@]}" \
  --set computer.allowNonVmTransport=true
expect_computer_pass firecracker-tools-on-no-optout --set computer.vmDriver=firecracker "${tools_on[@]}"
expect_computer_failure g3-optout 'VM_DRIVER in secretEnv' "${optout[@]}" \
  --set services.computer-runtime.secretEnv.VM_DRIVER.path=magnet/computer-runtime/vm --set services.computer-runtime.secretEnv.VM_DRIVER.key=k
expect_computer_failure g4-optout 'set the driver only through computer.vmDriver' "${optout[@]}" \
  --set-string services.computer-runtime.env.VM_DRIVER=firecracker
expect_computer_failure g5-optout 'it must be fake or firecracker' --skip-schema-validation "${optout[@]}" --set-string computer.vmDriver=cloud-hypervisor
# NODE_ENV from secretEnv cannot be read, so it counts as production: the default values (no NODE_ENV=production)
# with NODE_ENV in secretEnv fail on G1 and G2 like a production render.
echo "::group::render computer-guard-node-env-secret-rejected"
node_env_secret=(--set services.agent-runtime.secretEnv.NODE_ENV.path=magnet/agent-runtime/env --set services.agent-runtime.secretEnv.NODE_ENV.key=k)
expect_node_env_secret_failure() { # <message fragment> <helm args...>
  local fragment=$1
  shift
  local errf="$out/computer-guard-node-env-secret.err"
  if "$helm_bin" template magnet "$chart" --namespace magnet "${node_env_secret[@]}" "$@" >/dev/null 2>"$errf"; then
    echo "::error::computer guard: NODE_ENV in secretEnv was not treated as production"
    exit 1
  fi
  grep -qF -- "$fragment" "$errf" || {
    echo "::error::computer guard: NODE_ENV in secretEnv failed, but not on the guard (expected '${fragment}'): $(cat "$errf")"
    exit 1
  }
}
expect_node_env_secret_failure 'computer.vmDriver is fake' "${tools_on[@]}"
expect_node_env_secret_failure 'VM_DAEMON_URL_TEMPLATE is set' "${daemon_url[@]}"
echo "::endgroup::"
# The manifest carries the normalised driver (the guard validates the normalised value): with schema validation
# skipped, " Firecracker " renders VM_DRIVER=firecracker.
echo "::group::render computer-guard-driver-normalised"
"$helm_bin" template magnet "$chart" --namespace magnet --skip-schema-validation \
  --set-string computer.vmDriver=' Firecracker ' >"$out/computer-guard-driver-normalised.yaml"
grep -qE '^ +value: "firecracker"$' "$out/computer-guard-driver-normalised.yaml" &&
  grep -B1 -E '^ +value: "firecracker"$' "$out/computer-guard-driver-normalised.yaml" | grep -qF 'name: VM_DRIVER' || {
  echo "::error::computer guard: VM_DRIVER is not the normalised value firecracker"
  exit 1
}
echo "::endgroup::"
# Outside production G1 and G2 stay quiet: the default values render with tools on and a daemon URL.
echo "::group::render computer-guard-non-production"
"$helm_bin" template magnet "$chart" --namespace magnet "${tools_on[@]}" "${daemon_url[@]}" >"$out/computer-guard-non-production.yaml"
echo "::endgroup::"

echo "Rendered and validated $((${#overlays[@]} + 5)) renders into ${out}"
