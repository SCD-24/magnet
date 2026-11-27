#!/usr/bin/env bash
# Seeds the dev-mode Vault of the kind smoke test with throw-away test material for every Vault
# path the chart reads: service secretEnv, mTLS (magnet/<svc>/tls), secretFiles (policy-guard
# signing keys) and the db-bootstrap roles path. Paths and keys come from deploy/services.yaml and
# deploy/helm/magnet/values.yaml via node, so they cannot drift from the chart. Role and password
# names come from infra/postgres/init/01-databases.sh. magnet/postgres/admin is written by the
# tofu smoke root (modules/postgres) and is only checked here, never overwritten.
# Usage: VAULT_TOKEN=<dev root token> deploy/ci/seed-vault.sh
# Needs: kubectl, curl, jq, openssl, node + `pnpm install` (yaml package).
# Env: VAULT_K8S_NAMESPACE (vault), VAULT_K8S_SERVICE (vault), VAULT_LOCAL_PORT (8200),
#      PG_HOST (magnet-pg-rw.magnet-data.svc). Every generated value is ::add-mask::ed.
set -euo pipefail
umask 077

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
cd "$root"

: "${VAULT_TOKEN:?VAULT_TOKEN (dev-mode root token, from the job env) is required}"
vault_ns=${VAULT_K8S_NAMESPACE:-vault}
vault_svc=${VAULT_K8S_SERVICE:-vault}
port=${VAULT_LOCAL_PORT:-8200}
mount=secret
pg_host=${PG_HOST:-magnet-pg-rw.magnet-data.svc}
addr="http://127.0.0.1:${port}"

work=$(mktemp -d)
pf=
cleanup() {
  [ -z "$pf" ] || kill "$pf" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

mask() {
  local line
  while IFS= read -r line; do
    [ -z "$line" ] || echo "::add-mask::${line}"
  done <<<"$1"
}

kubectl port-forward -n "$vault_ns" "svc/${vault_svc}" "${port}:8200" >/dev/null 2>&1 &
pf=$!
for _ in $(seq 1 30); do
  curl -fsS "${addr}/v1/sys/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "${addr}/v1/sys/health" >/dev/null

vault_api() { curl -fsS -H "X-Vault-Token: ${VAULT_TOKEN}" "$@"; }

# service -> "<postgres role>:<password key under rolesPath>" (roles: infra/postgres/init/01-databases.sh;
# the migrator uses the `magnet` role).
declare -A role_of=(
  [platform-api]=magnet_platform_api:platform_api
  [event-ingestion]=magnet_event_ingestion:event_ingestion
  [agent-runtime]=magnet_runtime:runtime
  [agent-worker]=magnet_agent_worker:agent_worker
  [task-scheduler]=magnet_task_scheduler:task_scheduler
  [computer-runtime]=magnet_computer_runtime:computer_runtime
  [tool-mcp-registry]=magnet_tool_registry:tool_registry
  [agent-registry]=magnet_agent_registry:agent_registry
  [memory-engine]=magnet_memory_engine:memory_engine
  [policy-guard]=magnet_policy_guard:policy_guard
  [migrator]=magnet:magnet
)
init_sql=infra/postgres/init/01-databases.sh

# One password per *_DB_PASSWORD variable the bootstrap script requires (key = lower(name - suffix)).
declare -A pw
while IFS= read -r var; do
  key=${var%_DB_PASSWORD}
  key=${key,,}
  pw["$key"]=$(openssl rand -hex 24)
  mask "${pw[$key]}"
done < <(grep -oE '[A-Z_]+_DB_PASSWORD' "$init_sql" | sort -u)

# Accumulated JSON object per Vault path; written once per path at the end.
declare -A data
put() { # path key value
  local cur=${data[$1]:-}
  [ -n "$cur" ] || cur='{}'
  data["$1"]=$(jq -c --arg k "$2" --arg v "$3" '. + {($k): $v}' <<<"$cur")
}

# --- test material -------------------------------------------------------------------------
ca_ready=
gen_tls() { # service name -> tls.crt, tls.key, bundle.pem under $work
  local n=$1
  if [ -z "$ca_ready" ]; then
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3 \
      -keyout "$work/ca.key" -out "$work/ca.crt" -subj '/CN=magnet-smoke-ca' \
      -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
    ca_ready=1
  fi
  # URI SAN: the SPIFFE ID service-kit reads as the peer identity (requireCaller / requireHttpCaller).
  printf 'subjectAltName=URI:spiffe://magnet.local/%s,DNS:%s,DNS:%s.magnet,DNS:%s.magnet.svc,DNS:%s.magnet.svc.cluster.local,DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=CA:FALSE\n' \
    "$n" "$n" "$n" "$n" "$n" >"$work/$n.ext"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
    -keyout "$work/$n.key" -out "$work/$n.csr" -subj "/CN=${n}" 2>/dev/null
  openssl x509 -req -in "$work/$n.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
    -out "$work/$n.crt" -days 3 -extfile "$work/$n.ext" 2>/dev/null
}

declare -A tls_done
gen_ed25519() { # <path> <key>: PKCS#8 Ed25519 key (format read by services/policy-guard/src/token/keys.rs), one per path/key
  pem_file="$work/ed25519-${1//\//-}-${2}.pem"
  [ -f "$pem_file" ] || openssl genpkey -algorithm ed25519 -out "$pem_file"
}

# The one VM CA shared by egress-proxy (cert + key) and computer-runtime (cert only). A CA already
# in Vault is reused, so a rerun never rotates it; the key is masked and never printed.
vm_ca_source=magnet/egress-proxy/vm-ca
vm_ca_ready=
ensure_vm_ca() { # -> $work/vm-ca.crt, $work/vm-ca.key
  [ -z "$vm_ca_ready" ] || return 0
  local old
  old=$(vault_api "${addr}/v1/${mount}/data/${vm_ca_source}" 2>/dev/null || true)
  if [ -n "$old" ] && jq -e '.data.data | has("ca.crt") and has("ca.key")' <<<"$old" >/dev/null 2>&1; then
    jq -r '.data.data["ca.crt"]' <<<"$old" >"$work/vm-ca.crt"
    jq -r '.data.data["ca.key"]' <<<"$old" >"$work/vm-ca.key"
  else
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3 \
      -keyout "$work/vm-ca.key" -out "$work/vm-ca.crt" -subj '/CN=magnet-smoke-vm-ca' \
      -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null
  fi
  mask "$(grep -v -- '-----' "$work/vm-ca.key")"
  vm_ca_ready=1
}

# --- plan: <path>\t<key>\t<kind> rows derived from the manifest and chart values ------------
plan=$(node --input-type=module - <<'JS'
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
const manifest = parse(readFileSync('deploy/services.yaml', 'utf8'));
const values = parse(readFileSync('deploy/helm/magnet/values.yaml', 'utf8'));
const rows = [];
rows.push([values.dbBootstrap.adminPath, '-', 'admin']);
rows.push([values.dbBootstrap.rolesPath, '-', 'roles']);
rows.push([values.migrations.databaseUrl.path, values.migrations.databaseUrl.key, 'dsn:migrator']);
// Temporal server TLS (#906): the chart's ExternalSecrets read magnet/temporal/<section>-tls
// (templates/externalsecrets-deps.yaml) for every section the kind overlay turns on.
const kindValues = parse(readFileSync('deploy/helm/magnet/ci/kind-values.yaml', 'utf8'));
if (kindValues.temporal?.enabled ?? values.temporal?.enabled) {
  for (const section of ['frontend', 'internode']) {
    const t = { ...values.temporal?.server?.tls?.[section], ...kindValues.temporal?.server?.tls?.[section] };
    if (t.enabled) rows.push([`magnet/temporal/${section}-tls`, '-', `temporal-tls:${t.serverName}`]);
  }
}
for (const s of manifest.services) {
  if (!s.deploy?.kubernetes) continue;
  if (values.services?.[s.name]?.enabled === false) continue;
  for (const [env, ref] of Object.entries(s.secretEnv ?? {})) {
    // Optional entries (the license key, #977) stay absent: a random value would be an invalid key.
    if (ref.optional) continue;
    rows.push([ref.path, ref.key, env === 'DATABASE_URL' ? `dsn:${s.name}` : env === 'TEMPORAL_PAYLOAD_KEY' ? 'temporal-codec' : 'random']);
  }
  // mtls in the chart values covers both `mtls` and Helm-only `helmMtls` from the manifest.
  if (values.services?.[s.name]?.mtls) rows.push([`magnet/${s.name}/tls`, '-', `tls:${s.name}`]);
  for (const f of s.secretFiles ?? []) {
    for (const key of f.keys) {
      const kind = f.mountPath.endsWith('/vm-ca') ? 'vm-ca' : key.endsWith('.pem') ? 'ed25519-pem' : key.endsWith('.json') ? 'ed25519-meta' : 'random';
      rows.push([f.path, key, kind]);
    }
  }
}
for (const row of rows) console.log(row.join('\t'));
JS
)

admin_path=
while IFS=$'\t' read -r path key kind; do
  case "$kind" in
    admin) admin_path=$path ;;
    roles)
      for k in "${!pw[@]}"; do put "$path" "$k" "${pw[$k]}"; done
      ;;
    dsn:*)
      svc=${kind#dsn:}
      [ -n "${role_of[$svc]:-}" ] || { echo "::error::no database role mapped for ${svc}"; exit 1; }
      role=${role_of[$svc]%%:*}
      grep -q "'${role}'" "$init_sql" || { echo "::error::role ${role} missing from ${init_sql}"; exit 1; }
      dsn="postgresql://${role}:${pw[${role_of[$svc]#*:}]}@${pg_host}:5432/magnet"
      mask "$dsn"
      put "$path" "$key" "$dsn"
      ;;
    temporal-codec) # Temporal payload key: <keyId>:<base64 of 32 bytes> (service-kit temporal-codec.ts), not hex
      v="k1:$(openssl rand -base64 32)"
      mask "$v"
      mask "${v#k1:}"
      put "$path" "$key" "$v"
      ;;
    random)
      v=$(openssl rand -hex 24)
      mask "$v"
      put "$path" "$key" "$v"
      ;;
    temporal-tls:*) # Temporal server cert (tls.crt, tls.key, ca.crt) whose SAN is the chart's serverName
      svc=${kind#temporal-tls:}
      if [ -z "${tls_done[$svc]:-}" ]; then gen_tls "$svc"; tls_done[$svc]=1; fi
      mask "$(cat "$work/$svc.key")"
      put "$path" tls.crt "$(cat "$work/$svc.crt")"
      put "$path" tls.key "$(cat "$work/$svc.key")"
      # The smoke CA signs the service client certificates and these server certificates, so one ca.crt
      # serves as clientCaFiles and rootCaFiles. Production should use separate issuers (chart README).
      put "$path" ca.crt "$(cat "$work/ca.crt")"
      ;;
    tls:*)
      svc=${kind#tls:}
      if [ -z "${tls_done[$svc]:-}" ]; then gen_tls "$svc"; tls_done[$svc]=1; fi
      mask "$(cat "$work/$svc.key")"
      put "$path" tls.crt "$(cat "$work/$svc.crt")"
      put "$path" tls.key "$(cat "$work/$svc.key")"
      put "$path" bundle.pem "$(cat "$work/ca.crt")"
      ;;
    ed25519-pem)
      gen_ed25519 "$path" "$key"
      mask "$(grep -v -- '-----' "$pem_file")"
      put "$path" "$key" "$(cat "$pem_file")"
      ;;
    vm-ca)
      ensure_vm_ca
      put "$path" "$key" "$(cat "$work/vm-${key}")"
      ;;
    ed25519-meta)
      now=$(date +%s)
      put "$path" "$key" "{\"not_before\":$((now - 3600)),\"not_after\":$((now + 2592000))}"
      ;;
    *) echo "::error::unknown seed kind ${kind}"; exit 1 ;;
  esac
done <<<"$plan"

# The admin entry (host/port/username/password/dsn) is owned by tofu; fail early if it is absent.
vault_api "${addr}/v1/${mount}/data/${admin_path}" >/dev/null ||
  { echo "::error::${admin_path} missing in Vault - run the tofu smoke apply first"; exit 1; }

for path in "${!data[@]}"; do
  [ "$path" != "$admin_path" ] || continue
  jq -c '{data: .}' <<<"${data[$path]}" |
    vault_api -X POST -H 'Content-Type: application/json' -d @- "${addr}/v1/${mount}/data/${path}" >/dev/null
  echo "seeded ${mount}/${path} ($(jq -r 'keys | join(",")' <<<"${data[$path]}"))"
done
