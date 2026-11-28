#!/usr/bin/env bash
# Install Magnet on one server with Docker Compose and the bundled TLS proxy (#1020, S4).
#
#   deploy/install.sh --domain magnet.example.com [--no-kvm] [--public-ip IP] [--skip-dns-check]
#   deploy/install.sh --render-only --domain magnet.example.com   # write .env and the realm, start nothing
#   deploy/install.sh --verify [--domain magnet.example.com]      # check an existing install's files
#   deploy/install.sh --render-realm                              # re-render the realm file of an existing .env
#
# What it does, in this order, and stops at the first failure:
#   1. Validates --domain as a plain lowercase DNS name (it is written into .env, the Caddyfile
#      environment and image build arguments).
#   2. Preflight: supported system (Debian 12 or 13, Ubuntu 22.04 or 24.04, x86-64), Docker and Compose,
#      /dev/kvm, disk, memory, ports 80 and 443 free, no earlier Magnet volumes on this host, DNS for the
#      four names.
#   3. Writes .env (mode 600) with every secret generated, and derives the issuer, the public URLs and
#      the OAuth redirect from --domain in ONE place (render_env).
#   4. Renders the Keycloak realm into deploy/rendered/realm/: sign-up off, redirect URI, post-logout URI
#      and web origin exactly https://<domain>... (no wildcard). The tracked infra/keycloak file is not
#      edited. Keycloak imports a realm only once, so this must happen before the first `up`.
#   5. verify_install: refuses to go on unless the files on disk satisfy the S4 rules. The proxy is not
#      started otherwise.
#   6. docker compose up -d --build with the production and proxy overlays.
#
# It never overwrites an existing .env, and refuses a host that already has Magnet volumes: a new domain
# changes the issuer, so it is a new install (see deploy/proxy/README.md, "Changing the domain").
# Needs bash, getent, ss and coreutils; docker only for the real install. Not run on a real host yet.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
REALM_SRC="$ROOT/infra/keycloak/magnet-realm.json"
REALM_DIR="$ROOT/deploy/rendered/realm"
REALM_OUT="$REALM_DIR/magnet-realm.json"
MIN_DISK_GIB="${MAGNET_MIN_DISK_GIB:-40}" # not measured yet (open item of #1020); a conservative guess
MIN_MEM_MIB="${MAGNET_MIN_MEM_MIB:-7000}" # not measured yet; about 8 GiB of RAM

# The systems this installer is meant for (decision 4 of #1020): ID and VERSION_ID of /etc/os-release, x86-64
# only. Add a release here only after the install has run on it. --render-only skips the preflight, so it
# also skips this check.
SUPPORTED_OS="debian:12 debian:13 ubuntu:22.04 ubuntu:24.04" # compared one entry at a time, whole string against whole string
OS_RELEASE_FILE="${MAGNET_OS_RELEASE_FILE:-/etc/os-release}" # a test hook; leave it unset on a real host

die() { echo "install: $*" >&2; exit 1; }
say() { echo "install: $*"; }

# A plain DNS name: lowercase letters, digits and hyphens in labels, at least two labels, no scheme, port,
# path, wildcard, underscore, trailing dot or IP address (the last label must contain a letter).
validate_domain() {
  local d="$1"
  [ -n "$d" ] || die "--domain is required (for example --domain magnet.example.com)"
  [ "${#d}" -le 240 ] || die "--domain is too long"
  [[ "$d" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
    || die "--domain '$d' is not a plain lowercase DNS name (no scheme, port, path, wildcard, trailing dot, IP address or single label; at least two labels)"
}

rand_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
rand_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

# Every value derived from the domain lives here and nowhere else (S4 finding 3).
render_env() {
  local d="$1" kvm="$2" tmp
  local auth="https://auth.$d"
  tmp="$(mktemp "$ROOT/.env.XXXXXX")"
  {
    echo "# Written by deploy/install.sh for $d. Mode 600: it holds every secret of this install,"
    echo "# and the only copy of TEMPORAL_PAYLOAD_KEY. Back it up with deploy/backup/backup.sh."
    echo "MAGNET_DOMAIN=$d"
    echo "MAGNET_RESTART_POLICY=unless-stopped"
    echo "MAGNET_REALM_DIR=./deploy/rendered/realm"
    echo
    echo "# Public URLs, all derived from MAGNET_DOMAIN. The VITE_* values are web-app build arguments."
    echo "KC_HOSTNAME=$auth"
    echo "KC_HOSTNAME_ADMIN=http://localhost:8080"
    echo "OIDC_ISSUER=$auth/realms/magnet"
    echo "OIDC_AUDIENCE=magnet-api"
    echo "# Production refuses http:// OIDC URLs (#905). The backends reach the issuer through the proxy"
    echo "# container (network alias auth.$d in deploy/compose/proxy.yml), so no plaintext opt-in."
    echo "OIDC_DISCOVERY_URL=$auth/realms/magnet"
    echo "OIDC_JWKS_URL=$auth/realms/magnet/protocol/openid-connect/certs"
    echo "OIDC_ALLOW_INSECURE_HTTP="
    echo "WEB_ORIGIN=https://$d"
    echo "OAUTH_REDIRECT_URI=https://$d/oauth/callback"
    echo "VITE_OIDC_ISSUER=$auth/realms/magnet"
    echo "VITE_OIDC_CLIENT_ID=magnet-web"
    echo "VITE_PLATFORM_API_URL=https://api.$d"
    echo "VITE_PLATFORM_WS_URL=wss://api.$d"
    echo "VITE_EVENT_INGESTION_URL=https://events.$d"
    echo
    echo "# Generated secrets."
    echo "POSTGRES_USER=postgres"
    echo "POSTGRES_PASSWORD=$(rand_hex 24)"
    local v
    for v in TEMPORAL KEYCLOAK MAGNET EVENT_INGESTION PLATFORM_API RUNTIME AGENT_WORKER MEMORY_ENGINE \
      AGENT_REGISTRY TASK_SCHEDULER COMPUTER_RUNTIME TOOL_REGISTRY POLICY_GUARD; do
      echo "${v}_DB_PASSWORD=$(rand_hex 24)"
    done
    echo "KEYCLOAK_ADMIN_USER=magnet-admin"
    echo "KEYCLOAK_ADMIN_PASSWORD=$(rand_hex 24)"
    for v in VAULT_DEV_ROOT_TOKEN VAULT_MODEL_GATEWAY_TOKEN VAULT_OAUTH_BROKER_TOKEN VAULT_EGRESS_PROXY_TOKEN; do
      echo "$v=$(rand_hex 24)"
    done
    echo "VAULT_REVOKE_SHARED_TOKEN=1"
    echo "MINIO_ROOT_USER=magnetminio"
    echo "MINIO_ROOT_PASSWORD=$(rand_hex 24)"
    for v in PLATFORM_API AGENT_WORKER COMPUTER_RUNTIME MEMORY_ENGINE; do
      echo "MINIO_${v}_PASSWORD=$(rand_hex 24)"
    done
    echo "COMPUTER_TICKET_SECRET=$(rand_hex 32)"
    echo "TEMPORAL_PAYLOAD_KEY=k1:$(rand_b64 32)"
    if [ "$kvm" = no ]; then
      echo
      echo "# No KVM (--no-kvm): computer-runtime starts no real VMs and agents get no computer tools."
      echo "VM_DRIVER=fake"
      echo "COMPUTER_VMS_AVAILABLE=false"
    fi
  } >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

# Replace exactly one occurrence of a line of the realm template, or fail: a template that changed shape
# must not be installed half rendered.
sub_once() { # file, fixed old line fragment, new text
  local n
  n="$(grep -cF -- "$2" "$1" || true)"
  [ "$n" = 1 ] || die "realm template $REALM_SRC changed: expected one '$2', found $n; not rendering"
  local old="$2" new="$3" line
  line="$(grep -F -- "$old" "$1")"
  # bash string replacement: no regex or sed metacharacters to worry about.
  local out="${line/"$old"/"$new"}"
  local tmp
  tmp="$(mktemp "$1.XXXXXX")"
  while IFS= read -r l || [ -n "$l" ]; do
    if [ "$l" = "$line" ]; then printf '%s\n' "$out"; else printf '%s\n' "$l"; fi
  done <"$1" >"$tmp"
  mv "$tmp" "$1"
}

render_realm() {
  local d="$1"
  [ -f "$REALM_SRC" ] || die "missing $REALM_SRC"
  mkdir -p "$REALM_DIR"
  cp "$REALM_SRC" "$REALM_OUT"
  sub_once "$REALM_OUT" '"registrationAllowed": true,' '"registrationAllowed": false,'
  sub_once "$REALM_OUT" '"redirectUris": ["http://localhost:5173/*"],' "\"redirectUris\": [\"https://$d/callback\"],"
  sub_once "$REALM_OUT" '"webOrigins": ["http://localhost:5173"],' "\"webOrigins\": [\"https://$d\"],"
  sub_once "$REALM_OUT" '"attributes": { "pkce.code.challenge.method": "S256" },' \
    "\"attributes\": { \"pkce.code.challenge.method\": \"S256\", \"post.logout.redirect.uris\": \"https://$d\" },"
  # Keycloak's container user reads these; the realm holds no secret. (umask 077 made them private.)
  chmod 755 "$ROOT/deploy/rendered" "$REALM_DIR"
  chmod 644 "$REALM_OUT"
}

# A missing key is an empty value, not a failure: under set -e a bare grep miss would end the script with no message.
env_value() { { grep -E "^$1=" "$ENV_FILE" || true; } | tail -n 1 | cut -d= -f2-; }

# The gate. Everything S4 requires of the files, checked on disk. Exit non-zero on the first problem.
verify_install() {
  local want="${1:-}" d auth mode
  [ -f "$ENV_FILE" ] || die "verify: no $ENV_FILE"
  d="$(env_value MAGNET_DOMAIN)"
  validate_domain "$d"
  if [ -n "$want" ] && [ "$want" != "$d" ]; then
    die "verify: this install is for '$d', not '$want'. A new domain changes the issuer: every token and session breaks and the web image must be rebuilt. Treat it as a new install (deploy/proxy/README.md, 'Changing the domain')."
  fi
  mode="$(stat -c %a "$ENV_FILE")"
  [ "$mode" = 600 ] || die "verify: $ENV_FILE has mode $mode, expected 600"
  auth="https://auth.$d"
  local k v
  for k in "KC_HOSTNAME=$auth" "KC_HOSTNAME_ADMIN=http://localhost:8080" "OIDC_ISSUER=$auth/realms/magnet" \
    "OIDC_DISCOVERY_URL=$auth/realms/magnet" "OIDC_JWKS_URL=$auth/realms/magnet/protocol/openid-connect/certs" \
    "VITE_OIDC_ISSUER=$auth/realms/magnet" "WEB_ORIGIN=https://$d" "OAUTH_REDIRECT_URI=https://$d/oauth/callback" \
    "VITE_PLATFORM_API_URL=https://api.$d" "VITE_PLATFORM_WS_URL=wss://api.$d" \
    "VITE_EVENT_INGESTION_URL=https://events.$d" "MAGNET_REALM_DIR=./deploy/rendered/realm"; do
    v="$(env_value "${k%%=*}")"
    if [ "$v" != "${k#*=}" ]; then
      if [ "${k%%=*}" = MAGNET_REALM_DIR ] && [ -z "$v" ]; then
        # A .env from before #1042 (a restored backup of an older install) has no such line.
        die "verify: .env MAGNET_REALM_DIR is '', expected './deploy/rendered/realm'. An .env written before the install script lacks it: add the line (echo 'MAGNET_REALM_DIR=./deploy/rendered/realm' >> .env) and run this again (deploy/backup/README.md, Restore)."
      fi
      die "verify: .env ${k%%=*} is '$v', expected '${k#*=}' (everything derives from MAGNET_DOMAIN)"
    fi
  done
  [ -z "$(env_value OIDC_ALLOW_INSECURE_HTTP)" ] || die "verify: OIDC_ALLOW_INSECURE_HTTP must be empty on an internet-facing install"
  [ -z "$(env_value MAGNET_BIND_ADDR)" ] || die "verify: MAGNET_BIND_ADDR must be empty (loopback)"
  [ -z "$(env_value MAGNET_INSECURE_DEV_AUTH)" ] || die "verify: MAGNET_INSECURE_DEV_AUTH must not be set"

  [ -f "$REALM_OUT" ] || die "verify: no rendered realm at $REALM_OUT; the proxy is not started without it"
  grep -qF '"registrationAllowed": false,' "$REALM_OUT" || die "verify: the realm allows sign-up; the proxy is not started"
  ! grep -qF '"registrationAllowed": true' "$REALM_OUT" || die "verify: the realm allows sign-up; the proxy is not started"
  # Same checks as deploy/proxy/proxy-guard.sh: no \u escapes (they can spell a key name), each key exactly once.
  ! grep -qF '\u' "$REALM_OUT" || die "verify: the realm contains a backslash-u escape; write key names and URLs in plain text"
  local key
  for key in '"redirectUris"' '"webOrigins"' 'post\.logout\.redirect\.uris'; do
    [ "$(grep -o "$key" "$REALM_OUT" | wc -l)" -eq 1 ] || die "verify: $key must occur exactly once in the realm"
  done
  grep -qF "\"redirectUris\": [\"https://$d/callback\"]," "$REALM_OUT" || die "verify: realm redirectUris are not exactly https://$d/callback"
  grep -qF "\"webOrigins\": [\"https://$d\"]," "$REALM_OUT" || die "verify: realm webOrigins are not exactly https://$d"
  grep -qF "\"post.logout.redirect.uris\": \"https://$d\"" "$REALM_OUT" || die "verify: realm post-logout URI is not exactly https://$d"
  ! grep -qi 'localhost' "$REALM_OUT" || die "verify: the realm still names localhost"
  if grep -E '"(redirectUris|webOrigins)"|post.logout.redirect.uris' "$REALM_OUT" | grep -q '\*'; then
    die "verify: a wildcard in the realm redirect URIs or web origins"
  fi
  say "verify: ok for $d"
}

# Addresses a name resolves to, sorted, one line.
resolve_ips() { getent ahostsv4 "$1" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ' | sed 's/ $//'; }

check_dns() {
  local d="$1" public_ip="$2" n ips first="" local_ips
  for n in "$d" "api.$d" "events.$d" "auth.$d"; do
    ips="$(resolve_ips "$n")"
    [ -n "$ips" ] || die "DNS: $n does not resolve. Create A records for $d, api.$d, events.$d and auth.$d pointing at this server first (a failed certificate request is retried and hits Let's Encrypt rate limits)."
    if [ -z "$first" ]; then first="$ips"; elif [ "$ips" != "$first" ]; then
      die "DNS: $n resolves to '$ips' but $d to '$first'; all four names must point at this server"
    fi
  done
  if [ -n "$public_ip" ]; then
    [ "$first" = "$public_ip" ] || die "DNS: the names resolve to '$first', not --public-ip $public_ip"
  else
    local_ips=" $( (hostname -I 2>/dev/null || true) | tr -s ' ' ' ') "
    for ip in $first; do
      case "$local_ips" in *" $ip "*) ;; *)
        die "DNS: the names resolve to '$first', which is not an address of this host. On a NAT or cloud host pass --public-ip <address>, or --skip-dns-check if you are sure." ;;
      esac
    done
  fi
}

check_ports() {
  local p
  for p in 80 443; do
    if ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p\$"; then
      die "port $p is already in use on this host; the proxy needs 80 and 443 for certificates"
    fi
  done
}

# One value of /etc/os-release, read as plain text (the file is never sourced, so nothing in it runs).
os_value() { { grep -E "^$1=" "$OS_RELEASE_FILE" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- | tr -d "\"'"; }

check_os() {
  local id ver arch
  [ -r "$OS_RELEASE_FILE" ] || die "cannot read $OS_RELEASE_FILE, so the operating system is unknown. Supported: Debian 12 or 13 and Ubuntu 22.04 or 24.04, on x86-64 (deploy/proxy/README.md, 'Supported systems')."
  id="$(os_value ID)"
  ver="$(os_value VERSION_ID)"
  arch="$(uname -m)"
  local entry ok=0
  for entry in $SUPPORTED_OS; do [ "$entry" = "$id:$ver" ] && ok=1; done # exact match: a value with spaces never matches a part of the list
  [ "$ok" = 1 ] || die "this system is '${id:-unknown} ${ver:-unknown}', which is not supported. Supported: Debian 12 or 13 and Ubuntu 22.04 or 24.04, on x86-64 (deploy/proxy/README.md, 'Supported systems')."
  [ "$arch" = x86_64 ] || die "this machine is '$arch'; only x86-64 (x86_64) is supported (deploy/proxy/README.md, 'Supported systems')."
}

check_prereqs() {
  local kvm="$1"
  check_os
  command -v docker >/dev/null || die "docker is not installed"
  docker info >/dev/null 2>&1 || die "docker is installed but this user cannot use it (is the daemon running? is the user in the docker group?)"
  docker compose version >/dev/null 2>&1 || die "the Docker Compose v2 plugin is missing (docker compose version fails)"
  if [ "$kvm" = yes ] && [ ! -e /dev/kvm ]; then
    die "/dev/kvm is missing: agent computers need KVM. Use a server with KVM, or pass --no-kvm to run without agent computers."
  fi
  local free_gib mem_mib
  free_gib="$(df -Pk "$ROOT" | awk 'NR==2 {print int($4/1048576)}')"
  [ "$free_gib" -ge "$MIN_DISK_GIB" ] || die "only ${free_gib} GiB free in $ROOT, need $MIN_DISK_GIB (an estimate, not measured yet)"
  mem_mib="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"
  [ "$mem_mib" -ge "$MIN_MEM_MIB" ] || die "only ${mem_mib} MiB of memory, need $MIN_MEM_MIB (an estimate, not measured yet)"
  check_ports
  # Earlier Magnet state: the realm is imported only once and an old volume would keep sign-up open.
  if docker volume ls -q | grep -qE '(^|_)(postgres18-data|vault-init-data)$'; then
    die "this host already has Magnet volumes. The install is for a new server: Keycloak imports the realm only once, so an existing realm would keep its old sign-up and redirect settings. Back up with deploy/backup/backup.sh and remove the old stack first."
  fi
}

main() {
  local domain="" kvm=yes render_only=0 verify_only=0 render_realm_only=0 skip_dns=0 public_ip=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --domain) [ "$#" -ge 2 ] || die "--domain needs a value"; domain="$2"; shift 2 ;;
      --domain=*) domain="${1#--domain=}"; shift ;;
      --public-ip) [ "$#" -ge 2 ] || die "--public-ip needs a value"; public_ip="$2"; shift 2 ;;
      --no-kvm) kvm=no; shift ;;
      --skip-dns-check) skip_dns=1; shift ;;
      --render-only) render_only=1; shift ;;
      --verify) verify_only=1; shift ;;
      --render-realm) render_realm_only=1; shift ;;
      -h | --help) sed -n '2,12p' "${BASH_SOURCE[0]}"; exit 0 ;;
      *) die "unknown option '$1' (see --help)" ;;
    esac
  done

  if [ "$render_realm_only" = 1 ]; then
    # After a restore (#1020, S5): backup.sh does not save deploy/rendered, and the proxy overlay mounts it. The
    # domain is the one in the restored .env; nothing else is written and no secret is touched.
    [ "$verify_only" = 0 ] && [ "$render_only" = 0 ] || die "--render-realm cannot be combined with --verify or --render-only"
    [ -f "$ENV_FILE" ] || die "--render-realm needs the .env of the install (restore it first); there is none at $ENV_FILE"
    local env_domain
    env_domain="$(env_value MAGNET_DOMAIN)"
    validate_domain "$env_domain"
    [ -z "$domain" ] || [ "$domain" = "$env_domain" ] || die "--domain '$domain' is not the MAGNET_DOMAIN of $ENV_FILE ('$env_domain')"
    render_realm "$env_domain"
    verify_install "$env_domain"
    say "rendered $REALM_OUT for $env_domain"
    exit 0
  fi

  if [ "$verify_only" = 1 ]; then
    [ -z "$domain" ] || validate_domain "$domain"
    verify_install "$domain"
    exit 0
  fi

  validate_domain "$domain"
  [ ! -e "$ENV_FILE" ] || die "$ENV_FILE already exists; this script never overwrites secrets. To check it run: deploy/install.sh --verify --domain $domain"
  if [ "$render_only" = 0 ]; then
    check_prereqs "$kvm"
    [ "$skip_dns" = 1 ] || check_dns "$domain" "$public_ip"
  fi

  render_env "$domain" "$kvm"
  render_realm "$domain"
  verify_install "$domain"
  say "wrote $ENV_FILE (mode 600) and $REALM_OUT"
  if [ "$render_only" = 1 ]; then
    say "--render-only: nothing started"
    exit 0
  fi

  cd "$ROOT"
  say "starting the stack (the first build takes a while)"
  docker compose --env-file .env --env-file deploy/compose/production.env \
    -f docker-compose.yml -f deploy/compose/proxy.yml up -d --build
  cat <<EOF

install: started. Open https://$domain/ once the certificates are issued (a minute or two).

Next, by hand:
  1. Sign-up is off. Create the first user in the Keycloak admin console through an SSH tunnel:
       ssh -L 8080:127.0.0.1:8080 <this server>   then   http://localhost:8080
     Sign in as KEYCLOAK_ADMIN_USER (in $ENV_FILE), realm "magnet", Users > Add user.
  2. Check that every service came up (run again any time):  deploy/status.sh --wait 300
     From ANOTHER host check the install from outside:  deploy/acceptance.sh --domain $domain
  3. Make an ENCRYPTED backup: $ENV_FILE is the only copy of the secrets, and a plain copy of it is not a backup.
       deploy/backup/backup.sh --recipient age1... --out DIR    (the private key stays off this server)
EOF
}

main "$@"
