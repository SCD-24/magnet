#!/bin/sh
# Helm installs (plan: Kubernetes, real Vault seeding): write every Vault entry the chart's ExternalSecrets read, with
# real random values, so a first install does not stop on a missing path. Run it once from a workstation, with an
# operator token that may read and write magnet/* and magnet-ops/seed-ca/* (VAULT_ADDR and VAULT_TOKEN set):
#
#   VAULT_ADDR=https://vault.example.com:8200 VAULT_TOKEN=... infra/vault/helm-seed.sh
#
# deploy/ci/seed-vault.sh is the smoke-test sibling: throw-away values for a dev-mode Vault in kind. This script is for a
# real Vault: it never replaces a value that is already there, so a rerun is safe and rotates nothing.
#
# What it seeds (paths and keys come from deploy/services.yaml and the chart values; infra/helm-vault-seed.test.ts fails
# when they drift):
#   magnet/postgres/roles          one random password per database role (the db-bootstrap hook creates the roles with them)
#   magnet/<svc>/db, magnet/migrator/db   database_url DSN built from the password above (a password already in Vault is used)
#   magnet/temporal/payload-codec  k1:<base64 of 32 random bytes>, shared by the four Temporal clients
#   magnet/keycloak/admin          username (admin) and a random password
#   magnet/policy-guard/signing-keys     Ed25519 key current.pem and its validity window current.json
#   magnet/policy-guard/keyset-root-key  Ed25519 root of trust root.pem (its public key is baked into the agent VM image: never
#                                  reseeded; the 64-hex public key is printed for scripts/agent-vm-image.sh)
#   magnet/egress-proxy/vm-ca, magnet/computer-runtime/vm-ca   the one VM CA (cert + key for the proxy, cert only for the runtime)
#   magnet/<svc>/tls               service certificate, key and CA bundle (SPIFFE id spiffe://<trust domain>/<svc>), see below
#   magnet/temporal/{frontend,internode}-tls   Temporal server certificates, see below
#   magnet/<svc>/s3, magnet/channel-gateway/slack, magnet/oauth-broker/github   only the values you pass in the environment
#
# What it does NOT seed (it says so at the end):
#   magnet/postgres/admin          owned by tofu (or you); the script only checks it can be read, before it writes anything
#   magnet/{model-gateway,oauth-broker,egress-proxy}/vault   tokens: issue them with infra/vault/helm-issue-tokens.sh issue
#   S3, Slack and GitHub credentials you did not pass in: they belong to the real services, a random value would be wrong
#   magnet/keycloak/tls, magnet/db-ca, magnet/platform-api/license   opt-in features; see the chart README
#
# Service certificates need a CA. Pick one:
#   SEED_CA_CERT=<file> SEED_CA_KEY=<file>  your own CA (PEM, key unencrypted). Checked: a CA certificate, the key matches, not
#                                           expiring within a day. The key is read from the file and is never stored in Vault.
#   SEED_GENERATE_CA=1                      make a CA once and keep it at magnet-ops/seed-ca/services (outside magnet/*, so
#                                           External Secrets cannot read the key); later runs reuse it.
# With neither (and no stored CA) the magnet/<svc>/tls and magnet/temporal/frontend-tls entries are skipped and listed.
# The Temporal internode certificate always comes from its own CA (magnet-ops/seed-ca/temporal-internode): the internode CA
# must not trust the service CA (chart README, "Authorizer").
#
# Rotation: delete the entry (kv metadata delete) and run again; expired service certificates are not renewed by a rerun.
#
# Env: VAULT_KV_MOUNT (secret), MAGNET_NAMESPACE (magnet; the namespace the DNS names of the certificates use),
# PG_HOST (magnet-pg-rw.magnet-data.svc), PG_DSN_PARAMS (appended to each DSN after ?, for example
# sslmode=verify-full&sslrootcert=/var/run/magnet/db-ca/ca.crt), SEED_TRUST_DOMAIN (magnet.local), SEED_CERT_DAYS (365),
# SEED_CA_DAYS (3650), SEED_SIGNING_KEY_DAYS (365), and the optional credentials MAGNET_S3_ACCESS_KEY, MAGNET_S3_SECRET_KEY,
# SLACK_SIGNING_SECRET, SLACK_BOT_TOKEN, GITHUB_OAUTH_CLIENT_SECRET.
#
# Values never appear in the output or on a command line: the vault CLI reads each one from a file in a 0700 temporary
# directory (key=@file) that is removed on exit. VAULT_ADDR must be https (plain http only for loopback).
set -eu
umask 077

mode_msg="usage: helm-seed.sh (no arguments; configuration is by environment)"
[ "$#" -eq 0 ] || { echo "$mode_msg" >&2; exit 2; }

die() {
  echo "helm-seed: $*" >&2
  exit 1
}

: "${VAULT_ADDR:?VAULT_ADDR is required}"
: "${VAULT_TOKEN:?VAULT_TOKEN is required (an operator token, never one of the service tokens)}"
mount="${VAULT_KV_MOUNT:-secret}"
ns="${MAGNET_NAMESPACE:-magnet}"
pg_host="${PG_HOST:-magnet-pg-rw.magnet-data.svc}"
pg_params="${PG_DSN_PARAMS:-}"
trust_domain="${SEED_TRUST_DOMAIN:-magnet.local}"
cert_days="${SEED_CERT_DAYS:-365}"
ca_days="${SEED_CA_DAYS:-3650}"
sign_days="${SEED_SIGNING_KEY_DAYS:-365}"

# Everything is checked before the first Vault call, so a typo changes nothing. grep matches line by line, so a value
# with a newline would pass when one of its lines fits: a newline is refused first.
nl="$(printf '\nx')"
nl="${nl%x}"
for v in "$ns" "$pg_host" "$pg_params" "$trust_domain"; do
  case "$v" in
    *"$nl"*) die "MAGNET_NAMESPACE, PG_HOST, PG_DSN_PARAMS and SEED_TRUST_DOMAIN must be one line each; nothing was changed." ;;
  esac
done
case "$VAULT_ADDR" in
  https://*) ;;
  http://127.0.0.1 | http://127.0.0.1:* | http://localhost | http://localhost:* | 'http://[::1]' | 'http://[::1]:'*) ;;
  *) die "VAULT_ADDR must be https:// (plain http only for loopback): the credentials would cross the network in clear; nothing was changed." ;;
esac
# The day counts are matched as whole strings with case, never with grep (which would pass "30" followed by a newline):
# plain digits only, no leading zero (the shell would read it as octal), at most six of them.
for v in "$cert_days" "$ca_days" "$sign_days"; do
  case "$v" in
    '' | *[!0123456789]* | 0*) die "SEED_CERT_DAYS, SEED_CA_DAYS and SEED_SIGNING_KEY_DAYS must be positive whole numbers of plain digits (got '$v'); nothing was changed." ;;
  esac
  [ "${#v}" -le 6 ] || die "SEED_CERT_DAYS, SEED_CA_DAYS and SEED_SIGNING_KEY_DAYS must be positive whole numbers of plain digits (got '$v'); nothing was changed."
done
printf '%s' "$ns" | grep -Eq '^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$' || die "MAGNET_NAMESPACE '$ns' is not a Kubernetes namespace name; nothing was changed."
printf '%s' "$pg_host" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$' || die "PG_HOST '$pg_host' is not a host name; nothing was changed."
printf '%s\n' "$pg_params" | grep -Eq '^[A-Za-z0-9_=&./:%-]*$' || die "PG_DSN_PARAMS has characters outside A-Za-z0-9_=&./:%-; nothing was changed."
printf '%s' "$trust_domain" | grep -Eq '^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$' || die "SEED_TRUST_DOMAIN '$trust_domain' is not a trust domain name; nothing was changed."
for tool in vault openssl od tail tr date; do
  command -v "$tool" >/dev/null 2>&1 || die "missing required tool: $tool; nothing was changed."
done
if [ -n "${SEED_CA_CERT:-}${SEED_CA_KEY:-}" ]; then
  [ -r "${SEED_CA_CERT:-}" ] && [ -r "${SEED_CA_KEY:-}" ] || die "SEED_CA_CERT and SEED_CA_KEY must both name readable files; nothing was changed."
fi
suffix_path="magnet-ops/seed-ca"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT HUP INT TERM
n=0
newfile() { n=$((n + 1)); file="$work/v$n"; }

seeded=0
kept=0
pending=""
note_pending() { pending="$pending
  - $1"; }

# --- Vault access ---------------------------------------------------------------------------------------------
# lookup <path> <key>: sets lk to present, key-absent or path-absent. Any other answer (permission, network, sealed)
# stops the run, so an error never looks like an empty entry.
lookup() {
  # stdout (the value) goes to /dev/null; only the error text is kept.
  if err="$(vault kv get -mount="$mount" -field="$2" "$1" 2>&1 >/dev/null </dev/null)"; then
    lk=present
    return 0
  fi
  case "$err" in
    *[Nn]o\ value\ found*) lk=path-absent ;;
    *not\ present\ in\ secret*) lk=key-absent ;;
    *) die "cannot read $mount/$1 key $2: $(printf '%s' "$err" | head -n 1)" ;;
  esac
}
# value_of <path> <key>: the value on stdout (callers keep it in a variable or a 0600 file, never print it).
value_of() { vault kv get -mount="$mount" -field="$2" "$1" 2>/dev/null </dev/null; }

# need_set <path> <key>...: returns 0 when every key is present (nothing to do) and 1 when none is. A partly present set
# stops the run: a certificate without its key (or the reverse) must be looked at, not completed with a new half.
need_set() {
  ns_path="$1"
  shift
  have=0
  total=0
  set_exists=0
  set_exists_path="$ns_path"
  for k in "$@"; do
    total=$((total + 1))
    lookup "$ns_path" "$k"
    case "$lk" in
      present) have=$((have + 1)); set_exists=1 ;;
      key-absent) set_exists=1 ;;
    esac
  done
  if [ "$have" -eq "$total" ]; then
    kept=$((kept + 1))
    echo "kept   $mount/$ns_path (already present)"
    return 0
  fi
  [ "$have" -eq 0 ] || die "$mount/$ns_path holds only part of its keys ($*): remove the entry (vault kv metadata delete) and run again; nothing was written for it."
  return 1
}
# write_set <path> <key> <file> [<key> <file>...]: one write for the whole set (put when the path is new, patch when it has other keys).
write_set() {
  ws_path="$1"
  shift
  ws_count=$(($# / 2))
  ws_keys=""
  ws_first_key="$1"
  ws_i=0
  while [ "$ws_i" -lt "$ws_count" ]; do
    ws_keys="$ws_keys $1"
    set -- "$@" "$1=@$2"
    shift 2
    ws_i=$((ws_i + 1))
  done
  # put or patch is decided for this path only: the answer of need_set counts when it was asked about this very path
  # (another need_set in between, such as store_ca's, says nothing about it), otherwise the path is looked up here.
  if [ "${set_exists_path:-}" = "$ws_path" ]; then
    ws_exists="$set_exists"
  else
    lookup "$ws_path" "$ws_first_key"
    ws_exists=0
    [ "$lk" = path-absent ] || ws_exists=1
  fi
  if [ "$ws_exists" -eq 1 ]; then
    vault kv patch -mount="$mount" "$ws_path" "$@" >/dev/null </dev/null || die "writing $mount/$ws_path failed"
  else
    vault kv put -mount="$mount" "$ws_path" "$@" >/dev/null </dev/null || die "writing $mount/$ws_path failed"
  fi
  seeded=$((seeded + 1))
  echo "seeded $mount/$ws_path ($(echo $ws_keys | tr ' ' ','))"
}

# --- generators ------------------------------------------------------------------------------------------------
ensure_hex() { # path key
  if need_set "$1" "$2"; then return 0; fi
  newfile
  openssl rand -hex 24 | tr -d '\n' >"$file"
  write_set "$1" "$2" "$file"
}
# From the environment: written when the variable is set, listed as not seeded otherwise. Never leaves the shell command line.
ensure_env() { # path key ENV_NAME
  if need_set "$1" "$2"; then return 0; fi
  if [ -z "$(printenv "$3" 2>/dev/null || true)" ]; then
    note_pending "$mount/$1 key $2: set $3 and run again (the value belongs to the real service)"
    return 0
  fi
  newfile
  printenv "$3" | tr -d '\n' >"$file"
  write_set "$1" "$2" "$file"
}

new_ca() { # name common-name -> $work/<name>.crt, $work/<name>.key
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days "$ca_days" \
    -keyout "$work/$1.key" -out "$work/$1.crt" -subj "/CN=$2" \
    -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>/dev/null ||
    die "openssl could not create the CA $2"
}
# store_ca <name> <vault path>: keep a generated CA outside magnet/* (External Secrets cannot read magnet-ops/*).
store_ca() {
  if need_set "$2" ca.crt ca.key; then
    value_of "$2" ca.crt >"$work/$1.crt"
    value_of "$2" ca.key >"$work/$1.key"
    return 0
  fi
  new_ca "$1" "$3"
  write_set "$2" ca.crt "$work/$1.crt" ca.key "$work/$1.key"
}
# leaf <name> <ca name> <san>: certificate and key for <name>, signed by the CA files $work/<ca name>.{crt,key}.
leaf() {
  printf 'subjectAltName=%s\nextendedKeyUsage=serverAuth,clientAuth\nbasicConstraints=CA:FALSE\n' "$3" >"$work/$1.ext"
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout "$work/$1.key" -out "$work/$1.csr" \
    -subj "/CN=$1" 2>/dev/null || die "openssl could not create a key for $1"
  openssl x509 -req -in "$work/$1.csr" -CA "$work/$2.crt" -CAkey "$work/$2.key" -CAcreateserial \
    -out "$work/$1.crt" -days "$cert_days" -extfile "$work/$1.ext" 2>/dev/null || die "openssl could not sign the certificate for $1"
}
ed_pub_hex() { openssl pkey -in "$1" -pubout -outform DER 2>/dev/null | tail -c 32 | od -An -tx1 -v | tr -d ' \n'; }

# --- preflight: nothing is written until this passes ------------------------------------------------------------
# Your own CA, validated before anything is written.
have_ca=""
if [ -n "${SEED_CA_CERT:-}" ]; then
  cp "$SEED_CA_CERT" "$work/svc-ca.crt"
  cp "$SEED_CA_KEY" "$work/svc-ca.key"
  openssl x509 -in "$work/svc-ca.crt" -noout -text 2>/dev/null | grep -q 'CA:TRUE' || die "SEED_CA_CERT is not a CA certificate (basicConstraints CA:TRUE); nothing was changed."
  openssl x509 -in "$work/svc-ca.crt" -noout -checkend 86400 >/dev/null 2>&1 || die "SEED_CA_CERT expires within a day or is unreadable; nothing was changed."
  cert_pub="$(openssl x509 -in "$work/svc-ca.crt" -noout -pubkey 2>/dev/null)"
  key_pub="$(openssl pkey -in "$work/svc-ca.key" -pubout 2>/dev/null)"
  { [ -n "$cert_pub" ] && [ "$cert_pub" = "$key_pub" ]; } || die "SEED_CA_KEY does not belong to SEED_CA_CERT; nothing was changed."
  have_ca=1
fi
# The admin entry is only checked (its value is discarded), never written.
admin_path="magnet/postgres/admin"
if ! err="$(vault kv get -mount="$mount" "$admin_path" 2>&1 >/dev/null </dev/null)"; then
  case "$err" in
    *[Nn]o\ value\ found*) die "$mount/$admin_path is missing: it holds the Postgres admin login (host, port, username, password, dsn) and is written by the tofu postgres module or by you; nothing was changed." ;;
    *) die "cannot read $mount/$admin_path: $(printf '%s' "$err" | head -n 1); nothing was changed." ;;
  esac
fi

# --- 1. database roles and DSNs ---------------------------------------------------------------------------------
roles_path="magnet/postgres/roles"
# Keys are the *_DB_PASSWORD variables of infra/postgres/init/01-databases.sh, lower-cased without the suffix.
pw_keys="temporal keycloak magnet event_ingestion platform_api runtime agent_worker memory_engine agent_registry task_scheduler computer_runtime tool_registry policy_guard"
for k in $pw_keys; do ensure_hex "$roles_path" "$k"; done

# <service> <postgres role> <password key under $roles_path>; the migrator logs in as the `magnet` role.
dsn_rows="migrator magnet magnet
platform-api magnet_platform_api platform_api
event-ingestion magnet_event_ingestion event_ingestion
agent-runtime magnet_runtime runtime
agent-worker magnet_agent_worker agent_worker
task-scheduler magnet_task_scheduler task_scheduler
computer-runtime magnet_computer_runtime computer_runtime
tool-mcp-registry magnet_tool_registry tool_registry
agent-registry magnet_agent_registry agent_registry
memory-engine magnet_memory_engine memory_engine
policy-guard magnet_policy_guard policy_guard"
dsn_suffix=""
[ -z "$pg_params" ] || dsn_suffix="?$pg_params"
while read -r svc role pwkey; do
  [ -n "$svc" ] || continue
  if need_set "magnet/$svc/db" database_url; then continue; fi
  pw="$(value_of "$roles_path" "$pwkey")" || die "cannot read the password $pwkey from $mount/$roles_path"
  printf '%s' "$pw" | grep -Eq '^[A-Za-z0-9._~-]+$' || die "the password $pwkey in $mount/$roles_path is empty or has characters that need escaping in a DSN (allowed: A-Za-z0-9._~-); fix it or remove the entry and run again."
  newfile
  printf 'postgresql://%s:%s@%s:5432/magnet%s' "$role" "$pw" "$pg_host" "$dsn_suffix" >"$file"
  pw=""
  write_set "magnet/$svc/db" database_url "$file"
done <<EOF
$dsn_rows
EOF

# --- 2. random secrets and signing keys -------------------------------------------------------------------------
if ! need_set magnet/temporal/payload-codec key; then
  newfile
  printf 'k1:%s' "$(openssl rand -base64 32 | tr -d '\n')" >"$file"
  write_set magnet/temporal/payload-codec key "$file"
fi
ensure_hex magnet/keycloak/admin password
if ! need_set magnet/keycloak/admin username; then
  newfile
  printf '%s' "${SEED_KEYCLOAK_ADMIN_USER:-admin}" >"$file"
  write_set magnet/keycloak/admin username "$file"
fi

if ! need_set magnet/policy-guard/signing-keys current.pem current.json; then
  newfile
  pem="$file"
  openssl genpkey -algorithm ed25519 -out "$pem" 2>/dev/null || die "openssl could not create the signing key"
  newfile
  now="$(date +%s)"
  printf '{"not_before":%s,"not_after":%s}' "$((now - 3600))" "$((now + sign_days * 86400))" >"$file"
  write_set magnet/policy-guard/signing-keys current.pem "$pem" current.json "$file"
fi
root_pub=""
if need_set magnet/policy-guard/keyset-root-key root.pem; then
  newfile
  value_of magnet/policy-guard/keyset-root-key root.pem >"$file"
  root_pub="$(ed_pub_hex "$file")"
else
  newfile
  openssl genpkey -algorithm ed25519 -out "$file" 2>/dev/null || die "openssl could not create the key-set root key"
  root_pub="$(ed_pub_hex "$file")"
  write_set magnet/policy-guard/keyset-root-key root.pem "$file"
fi

# --- 3. the VM CA -----------------------------------------------------------------------------------------------
if need_set magnet/egress-proxy/vm-ca ca.crt ca.key; then
  value_of magnet/egress-proxy/vm-ca ca.crt >"$work/vm-ca.crt"
else
  new_ca vm-ca "Magnet agent VM CA"
  write_set magnet/egress-proxy/vm-ca ca.crt "$work/vm-ca.crt" ca.key "$work/vm-ca.key"
fi
if ! need_set magnet/computer-runtime/vm-ca ca.crt; then
  write_set magnet/computer-runtime/vm-ca ca.crt "$work/vm-ca.crt"
fi

# --- 4. credentials of the real services (only what the environment provides) -------------------------------------
for svc in platform-api agent-worker memory-engine; do
  ensure_env "magnet/$svc/s3" access_key MAGNET_S3_ACCESS_KEY
  ensure_env "magnet/$svc/s3" secret_key MAGNET_S3_SECRET_KEY
done
ensure_env magnet/channel-gateway/slack signing_secret SLACK_SIGNING_SECRET
ensure_env magnet/channel-gateway/slack bot_token SLACK_BOT_TOKEN
ensure_env magnet/oauth-broker/github client_secret GITHUB_OAUTH_CLIENT_SECRET

# --- 5. certificates ---------------------------------------------------------------------------------------------
# The service CA: your files (checked in the preflight), else the one kept in magnet-ops, else a new one when SEED_GENERATE_CA=1.
ca_path="$suffix_path/services"
if [ -n "$have_ca" ]; then
  echo "using the CA of SEED_CA_CERT (its key stays out of Vault)"
else
  lookup "$ca_path" ca.key
  if [ "$lk" = present ]; then
    value_of "$ca_path" ca.crt >"$work/svc-ca.crt"
    value_of "$ca_path" ca.key >"$work/svc-ca.key"
    have_ca=1
    echo "using the CA kept at $mount/$ca_path"
  elif [ "${SEED_GENERATE_CA:-}" = 1 ]; then
    store_ca svc-ca "$ca_path" "Magnet service CA"
    have_ca=1
  fi
fi

# <service> rows: every service with an mtls block in the chart (deploy/services.yaml `mtls` or `helmMtls`).
tls_services="platform-api event-ingestion channel-gateway agent-runtime agent-worker task-scheduler agent-registry tool-mcp-registry memory-engine model-gateway connector-runner policy-guard egress-proxy oauth-broker computer-runtime"
if [ -n "$have_ca" ]; then
  for svc in $tls_services; do
    if need_set "magnet/$svc/tls" tls.crt tls.key bundle.pem; then continue; fi
    san="URI:spiffe://$trust_domain/$svc,DNS:$svc,DNS:$svc.$ns,DNS:$svc.$ns.svc,DNS:$svc.$ns.svc.cluster.local"
    leaf "$svc" svc-ca "$san"
    write_set "magnet/$svc/tls" tls.crt "$work/$svc.crt" tls.key "$work/$svc.key" bundle.pem "$work/svc-ca.crt"
  done
  # Temporal frontend: signed by the service CA, so the one ca.crt is both what the clients verify the server with and
  # what the frontend verifies the clients with (chart README, "Trust model").
  if ! need_set magnet/temporal/frontend-tls tls.crt tls.key ca.crt; then
    leaf temporal-frontend svc-ca "DNS:temporal-frontend"
    write_set magnet/temporal/frontend-tls tls.crt "$work/temporal-frontend.crt" tls.key "$work/temporal-frontend.key" ca.crt "$work/svc-ca.crt"
  fi
else
  note_pending "magnet/<service>/tls (15 services) and magnet/temporal/frontend-tls: no CA. Set SEED_CA_CERT and SEED_CA_KEY, or SEED_GENERATE_CA=1, and run again"
fi
# Temporal internode: its own CA, never the service CA.
if ! need_set magnet/temporal/internode-tls tls.crt tls.key ca.crt; then
  store_ca internode-ca "$suffix_path/temporal-internode" "Magnet Temporal internode CA"
  leaf temporal-internode internode-ca "DNS:temporal-internode"
  write_set magnet/temporal/internode-tls tls.crt "$work/temporal-internode.crt" tls.key "$work/temporal-internode.key" ca.crt "$work/internode-ca.crt"
fi

# --- summary -----------------------------------------------------------------------------------------------------
echo ""
echo "done: $seeded written, $kept already present."
echo "agent VM image: KEYSET_ROOT_PUBKEY=$root_pub (public key of magnet/policy-guard/keyset-root-key; bake it into the image)"
echo "NOT seeded by this script:"
echo "  - the three Vault client tokens magnet/{model-gateway,oauth-broker,egress-proxy}/vault: run infra/vault/helm-issue-tokens.sh issue"
echo "  - magnet/keycloak/tls, magnet/db-ca and magnet/platform-api/license (opt-in; chart README)"
[ -z "$pending" ] || printf '  - still missing:%s\n' "$pending"
exit 0
