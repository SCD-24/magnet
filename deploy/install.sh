#!/usr/bin/env bash
# Install Magnet on one server with Docker Compose and the bundled TLS proxy (#1020, S4).
#
#   deploy/install.sh --domain magnet.example.com [--no-kvm] [--public-ip IP] [--skip-dns-check]
#   deploy/install.sh --domain magnet.example.com --pull --image-tag TAG   # prebuilt ghcr images, see below
#   deploy/install.sh --render-only --domain magnet.example.com   # write .env and the realm, start nothing
#   deploy/install.sh --verify [--domain magnet.example.com]      # check an existing install's files
#   deploy/install.sh --render-realm                              # re-render the realm file of an existing .env
#   deploy/install.sh --domain magnet.example.com --create-user you@example.com [--name "Your Name"]
#   deploy/install.sh --create-user you@example.com [--name "Your Name"]   # on a running install: just the user
#   deploy/install.sh local [--no-kvm] [--pull --image-tag TAG | --build] [--preflight-only | --no-start] [--no-wait]
#
# `local` is the one-machine install: no domain, no proxy, no TLS; everything on http://localhost, every port bound
# to 127.0.0.1. The block "local mode" above local_main says what it does. It is the same command again on an upgrade:
# it only fills keys the .env lacks (deploy/env-gen.sh) and starts the stack.
# Images (local only): by default it uses the published images (.github/workflows/publish-images.yml) when this
# checkout has them: a clean checkout of a `v*` release tag or of a main commit whose `sha-<commit>` images exist. The
# preflight says which, and says why when it falls back to building every image from the checkout. --build always
# builds. --pull --image-tag TAG requires the published images of TAG (and stops when they are not there).
# The published web-app image reads its URLs when the container starts, so local mode pulls it too.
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
# --pull (default off: the default builds every image from this checkout; `local` chooses by itself, see above)
# uses the prebuilt Magnet images of ghcr.io/scd-24 instead. It needs --image-tag TAG or MAGNET_IMAGE_TAG (a published tag; CI tags images with the
# commit sha; empty, dev and latest are refused) and a checkout at that same commit. The images are pulled in
# the preflight, before anything is written: if a pull fails (private image, no `docker login ghcr.io`) the
# script stops with nothing written. The web-app image is the exception in a domain install: the domain is baked
# into it at build time (VITE_* build arguments), so it is always built here from the checkout. --pull is written to .env as
# MAGNET_IMAGE_TAG; the images are not signed or pinned by digest.
#
# It never overwrites an existing .env, and refuses a host that already has Magnet volumes: a new domain
# changes the issuer, so it is a new install (see deploy/proxy/README.md, "Changing the domain").
# Needs bash, getent, ss and coreutils; docker only for the real install. Has run on a real host (preview).
#
# --create-user EMAIL [--name "First Last"] creates the first (or any) user in the realm "magnet", so no SSH-tunnel
# admin console step is needed. With --domain it runs after the stack was started (it waits up to
# MAGNET_CREATE_USER_WAIT_S seconds, default 300, for Keycloak); alone it uses the running install of this checkout
# (default wait 120 s). It makes a random temporary password, prints it ONCE on stdout and makes Keycloak ask for a
# new one at the first login. It runs kcadm INSIDE the keycloak container with that container's own admin
# credentials, so the admin secret never leaves the container and is never printed; the user and the temporary
# password reach the container on stdin, not on a command line. Not run against a real Keycloak yet.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
REALM_SRC="$ROOT/infra/keycloak/magnet-realm.json"
REALM_DIR="$ROOT/deploy/rendered/realm"
REALM_OUT="$REALM_DIR/magnet-realm.json"
MIN_DISK_GIB="${MAGNET_MIN_DISK_GIB:-40}" # not measured yet (open item of #1020); a conservative guess
MIN_MEM_MIB="${MAGNET_MIN_MEM_MIB:-7000}" # not measured yet; about 8 GiB of RAM
COMPOSE_SERVICES_FILE="$ROOT/deploy/compose/services.generated.yml" # where the Magnet image names are read from
IMAGE_REGISTRY_PREFIX="ghcr.io/scd-24/magnet-"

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

# The .env of a domain install. Every value derived from the domain, and every generated secret, comes from
# deploy/env-gen.sh (one catalogue of keys for the domain and the local install, S4 finding 3).
render_env() {
  local d="$1" kvm="$2" tag="${3:-}"
  local -a args=(--file "$ENV_FILE" --mode domain --domain "$d")
  [ "$kvm" != no ] || args+=(--no-kvm)
  [ -z "$tag" ] || args+=(--image-tag "$tag")
  [ -f "$ROOT/deploy/env-gen.sh" ] || die "missing $ROOT/deploy/env-gen.sh"
  bash "$ROOT/deploy/env-gen.sh" "${args[@]}" >/dev/null || die "deploy/env-gen.sh failed (message above); no .env was written"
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

# A line sets a key the way env-gen.sh and Compose's dotenv read it: leading blanks, an optional `export `, blanks
# around `=` or `:` (`KEY: value`). The pattern is env-gen's own key_line_re (sourced in a subshell, so env-gen's die/say and its
# set -euo/umask never reach this script): a second copy here would let `export KEY=1` pass --verify unseen.
key_line_re() ( . "$ROOT/deploy/env-gen.sh" && key_line_re "$1" )
# A missing key is an empty value, not a failure: under set -e a bare grep miss would end the script with no message.
env_value() {
  local re
  re="$(key_line_re "$1")" || die "cannot read key_line_re from deploy/env-gen.sh"
  { grep -E "$re" "$ENV_FILE" || true; } | tail -n 1 | sed -E "s/$re[[:space:]]*//"
}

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
  # Each value is read into a variable first: a failing env_value then stops the script (set -e), where inside
  # `[ -z "$(env_value K)" ]` its failure would read as an empty value and the check would pass.
  v="$(env_value OIDC_ALLOW_INSECURE_HTTP)"
  [ -z "$v" ] || die "verify: OIDC_ALLOW_INSECURE_HTTP must be empty on an internet-facing install"
  v="$(env_value MAGNET_BIND_ADDR)"
  [ -z "$v" ] || die "verify: MAGNET_BIND_ADDR must be empty (loopback)"
  v="$(env_value MAGNET_FIRST_USER_ADMIN)"
  [ -z "$v" ] || die "verify: MAGNET_FIRST_USER_ADMIN must be empty on a domain install (it is the local-mode first-admin rule)"
  v="$(env_value MAGNET_INSECURE_DEV_AUTH)"
  [ -z "$v" ] || die "verify: MAGNET_INSECURE_DEV_AUTH must not be set"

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
  check_no_old_volumes
}

# Earlier Magnet state in Docker volumes stops both the domain install and the local one.
check_no_old_volumes() {
  # The realm is imported only once and an old volume would keep sign-up open.
  # main() stops on an existing .env before this, so here there is no .env: uninstall.sh and backup.sh both need
  # one and cannot help. The message names the exact volumes instead, only those of the project that was found.
  local all vols="" p v
  all="$(docker volume ls -q)"
  if grep -qE '(^|_)(postgres18-data|vault-init-data)$' <<<"$all"; then
    while IFS= read -r p; do
      for v in postgres18-data minio-data vault-data vault-init-data spire-server-data spire-agent-data \
        computer-runtime-state computer-runtime-cold-tier proxy-data proxy-config; do
        if grep -Fxq -- "${p}${v}" <<<"$all"; then vols="$vols ${p}${v}"; fi
      done
    done < <(grep -E '(^|_)(postgres18-data|vault-init-data)$' <<<"$all" | sed -E 's/(postgres18-data|vault-init-data)$//' | sort -u)
    die "this server already has Magnet data in Docker volumes:${vols}. The installer is for a clean server: Keycloak reads its sign-up and redirect settings only once, so an old realm would keep the old ones. If this is a failed first install with nothing to keep, remove those volumes and run this again: docker volume rm${vols} (Docker refuses while a container still uses one: stop that stack first). If the data matters, do not remove them: vault-init-data holds the Vault unseal key, and without it every provider API key stored in Vault is gone for good. There is no .env here, so deploy/backup/backup.sh and deploy/uninstall.sh cannot work on them; restore the .env of that install first. Nothing was written."
  fi
}

# An image tag for --pull: plain tag characters, and a real release: empty, dev and latest are what the Compose
# files use for a local build (same rule as deploy/update.sh). The tag goes into .env and a command line.
validate_image_tag() {
  local t="$1"
  [ -n "$t" ] || die "--pull needs an image tag: pass --image-tag TAG or set MAGNET_IMAGE_TAG (CI tags its images with the commit sha)"
  case "$(printf '%s' "$t" | tr 'A-Z' 'a-z')" in
    dev | latest) die "image tag '$t' is not a pinned release (empty, dev and latest are the local-build defaults). Pass the tag of a published build." ;;
  esac
  [[ "$t" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "image tag '$t' is not a valid Docker tag (letters, digits, _ . -; at most 128 characters)"
}

# A tag that is a full commit sha (`<sha>` or the `sha-<sha>` that publish-images.yml pushes for main) must be the
# commit of this checkout: the Compose files, the migrations and the images have to match. Skipped when this is not a
# git checkout (a release tarball) or git is missing.
check_tag_matches_checkout() {
  local t="$1" head
  [[ "$t" =~ ^(sha-)?[0-9a-f]{40}$ ]] || return 0
  t="${t#sha-}"
  command -v git >/dev/null || return 0
  head="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null)" || return 0
  [ "$head" = "$t" ] || die "image tag $t is not the commit of this checkout ($head). Check out that commit, or pass the tag that belongs to this checkout."
}

# The Magnet images the Compose files name, one per line, without the tag. web-app is left out unless $1 is
# with-web-app: a domain install builds it (the domain is baked in), the published image does not need that.
magnet_images() {
  local web="${1:-}"
  [ -f "$COMPOSE_SERVICES_FILE" ] || die "missing $COMPOSE_SERVICES_FILE"
  { grep -oE "$IMAGE_REGISTRY_PREFIX[a-z0-9-]+:" "$COMPOSE_SERVICES_FILE" || true; } | sort -u \
    | { if [ "$web" = with-web-app ]; then cat; else grep -v -- '-web-app:$' || true; fi; } | sed 's/:$//' || true
}

# Pull every prebuilt image. Options after the tag: --with-web-app (the published web-app image reads its URLs when
# it starts, so local mode pulls it too) and --soft (return 1 with a message instead of stopping: the caller builds).
# Nothing has been written when this runs.
pull_images() {
  local tag="$1" img n=0 web="" soft=0
  shift
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --with-web-app) web=with-web-app ;;
      --soft) soft=1 ;;
      *) die "internal error: pull_images option '$1'" ;;
    esac
    shift
  done
  while IFS= read -r img; do
    [ -n "$img" ] || continue
    say "pulling $img:$tag"
    if ! docker pull --quiet "$img:$tag" >/dev/null; then
      [ "$soft" = 0 ] || { say "could not pull $img:$tag (docker's message is above)"; return 1; }
      die "could not pull $img:$tag (docker's message is above). If the image is private or you are not logged in, run: docker login ghcr.io (a token with read:packages), then run this again. Or build from source: leave out --pull (local install: --build). Nothing was written."
    fi
    n=$((n + 1))
  done < <(magnet_images "$web")
  [ "$n" -gt 0 ] || die "found no Magnet image names in $COMPOSE_SERVICES_FILE; not pulling"
  say "pulled $n images"
}

# The tag of the published images that belong to this checkout, for `local` without --pull or --build: a release tag
# (vX.Y.Z, vX.Y.Z-rc.1) on HEAD, else sha-<HEAD> (what .github/workflows/publish-images.yml pushes for a main commit).
# Prints the tag and returns 0; or prints the reason and returns 1 when the checkout cannot have published images: not
# a git checkout of its own (a release tarball), or uncommitted changes to tracked files (the images would not match).
# Called in a command substitution, so the answer, not a global, carries the reason.
RELEASE_TAG_RE='^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$'
auto_image_tag() {
  local top head tag
  command -v git >/dev/null 2>&1 || { printf '%s' "git is not installed"; return 1; }
  top="$(git -C "$ROOT" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -z "$top" ] || [ "$(cd "$top" && pwd -P)" != "$(cd "$ROOT" && pwd -P)" ]; then
    printf '%s' "this is not a git checkout (a release tarball has no commit to look up: pass --pull --image-tag TAG to use the images of a release)"
    return 1
  fi
  git -C "$ROOT" diff --quiet HEAD -- 2>/dev/null \
    || { printf '%s' "tracked files have uncommitted changes, so no published image matches this checkout"; return 1; }
  head="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || true)"
  [[ "$head" =~ ^[0-9a-f]{40}$ ]] || { printf '%s' "cannot read the commit of this checkout"; return 1; }
  # A final release (vX.Y.Z) wins over a pre-release (vX.Y.Z-rc.1) on the same commit; sort -V alone would put the rc last.
  tag="$({ git -C "$ROOT" tag --points-at HEAD 2>/dev/null || true; } | { grep -E "$RELEASE_TAG_RE" || true; } | sort -V | { grep -v -- '-' || true; } | tail -n 1)"
  [ -n "$tag" ] || tag="$({ git -C "$ROOT" tag --points-at HEAD 2>/dev/null || true; } | { grep -E "$RELEASE_TAG_RE" || true; } | sort -V | tail -n 1)"
  [ -n "$tag" ] || tag="sha-$head"
  printf '%s' "$tag"
}

# Make MAGNET_IMAGE_TAG of an existing .env the tag that was just pulled. env-gen.sh never changes a value, so an
# upgrade to newer images would otherwise keep running the old ones. Announced, and only for `local`.
pin_env_image_tag() {
  local tag="$1" old
  old="$(env_value MAGNET_IMAGE_TAG)"
  [ -n "$old" ] && [ "$old" != "$tag" ] || return 0
  say "MAGNET_IMAGE_TAG in $ENV_FILE: $old -> $tag (the images just pulled)"
  ( . "$ROOT/deploy/env-gen.sh" && replace_last "$ENV_FILE" MAGNET_IMAGE_TAG "$tag" ) || die "cannot update MAGNET_IMAGE_TAG in $ENV_FILE"
}

# Compose with the installer's flags, from the repository root.
compose_cmd() { (cd "$ROOT" && docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml -f deploy/compose/proxy.yml "$@"); }

# Runs inside the keycloak container as `sh -c SCRIPT sh WAIT_SECONDS`. stdin: line 1 the user JSON, line 2 the
# reset-password JSON (the temporary password). The admin login comes from the container's own environment
# (KC_BOOTSTRAP_ADMIN_USERNAME / _PASSWORD, set by docker-compose.yml) and goes to kcadm through KC_CLI_PASSWORD,
# never an argument. Exit codes: 10 cannot log in to the admin API, 11 user exists, 12 create failed, 13 password
# not set (the half-made user is deleted again), 14 unexpected answer, 20 no input, 21 no admin credentials.
read -r -d '' KC_CREATE_USER_SCRIPT <<'EOS' || true
set -u
KCADM="${KCADM:-/opt/keycloak/bin/kcadm.sh}"
URL="${KC_ADMIN_URL:-http://localhost:8080}"
WAIT="${1:-0}"
IFS= read -r USER_JSON || exit 20
IFS= read -r PW_JSON || exit 20
[ -n "${KC_BOOTSTRAP_ADMIN_USERNAME:-}" ] && [ -n "${KC_BOOTSTRAP_ADMIN_PASSWORD:-}" ] || exit 21
CONFIG="$(mktemp)"
ERR="$(mktemp)"
trap 'rm -f "$CONFIG" "$ERR"' EXIT
trap 'exit 143' HUP INT TERM
kc() { "$KCADM" "$@" --config "$CONFIG"; }
waited=0
while :; do
  if (
    KC_CLI_PASSWORD="$KC_BOOTSTRAP_ADMIN_PASSWORD"
    export KC_CLI_PASSWORD
    kc config credentials --server "$URL" --realm master --user "$KC_BOOTSTRAP_ADMIN_USERNAME"
  ) >/dev/null 2>"$ERR"; then
    break
  fi
  if [ "$waited" -ge "$WAIT" ]; then
    tail -n 1 "$ERR" >&2
    exit 10
  fi
  sleep 5
  waited=$((waited + 5))
done
if ! ID="$(printf '%s' "$USER_JSON" | kc create users -r magnet -f - -i 2>"$ERR")"; then
  case "$(cat "$ERR")" in *[Ee]xists*) exit 11 ;; esac
  tail -n 1 "$ERR" >&2
  exit 12
fi
case "$ID" in '' | *[!0-9a-f-]*) exit 14 ;; esac
if ! printf '%s' "$PW_JSON" | kc update "users/$ID/reset-password" -r magnet -n -f - >/dev/null 2>"$ERR"; then
  tail -n 1 "$ERR" >&2
  kc delete "users/$ID" -r magnet >/dev/null 2>&1
  exit 13
fi
EOS

# An email as the user name: one @, a dotted domain, only plain characters (it goes into JSON and a log line).
validate_email() {
  local e="$1" re='^[A-Za-z0-9._%+-]+@([A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$'
  [ -n "$e" ] || die "--create-user needs an email address"
  [ "${#e}" -le 254 ] || die "--create-user: the email address is too long"
  [[ "$e" =~ $re ]] || die "--create-user '$e' is not a plain email address (letters, digits and . _ % + - before the @, a dotted domain after it)"
}

# A display name: no quote, backslash or control character (it goes into JSON), at most 100 characters.
validate_name() {
  local n="$1" re='^[^"\\[:cntrl:]]{1,100}$'
  [[ "$n" =~ $re ]] || die "--name must be 1 to 100 characters with no double quote, backslash or control character"
}

# Create the user in realm "magnet", print the temporary password once. $1 email, $2 name (may be empty), $3 the
# wait for Keycloak in seconds. Returns 0 or dies with a message; the password is only ever printed on success.
create_user() {
  local email="$1" name="$2" wait_s="$3" first="" last="" pw rc=0 user_json pw_json
  email="$(printf '%s' "$email" | tr 'A-Z' 'a-z')"
  [[ "$wait_s" =~ ^[0-9]{1,5}$ ]] || die "MAGNET_CREATE_USER_WAIT_S must be a number of seconds"
  [ -n "$(compose_cmd ps -q keycloak 2>/dev/null)" ] || die "the keycloak container is not running; start the stack first (docker compose ps)"
  first="${name%% *}"
  [ "$first" = "$name" ] || last="${name#* }"
  pw="$(rand_hex 3)-$(rand_hex 3)-$(rand_hex 3)-$(rand_hex 3)"
  user_json="{\"username\":\"$email\",\"email\":\"$email\",\"enabled\":true,\"emailVerified\":true"
  [ -z "$first" ] || user_json="$user_json,\"firstName\":\"$first\""
  [ -z "$last" ] || user_json="$user_json,\"lastName\":\"$last\""
  user_json="$user_json}"
  pw_json="{\"type\":\"password\",\"value\":\"$pw\",\"temporary\":true}"
  say "creating user $email in realm magnet"
  printf '%s\n%s\n' "$user_json" "$pw_json" | compose_cmd exec -T keycloak sh -c "$KC_CREATE_USER_SCRIPT" sh "$wait_s" || rc=$?
  case "$rc" in
    0) ;;
    10) die "could not log in to the Keycloak admin API inside the container (Keycloak not up yet, or the admin password in $ENV_FILE is not the one Keycloak was first started with). Wait for 'deploy/status.sh --wait 300', then run: deploy/install.sh --create-user $email" ;;
    11) die "a user '$email' already exists in realm magnet; nothing was changed" ;;
    12 | 14) die "Keycloak refused to create the user (its last message is above); nothing was created" ;;
    13) die "the user was created but its password could not be set (message above), so it was deleted again; nothing is left" ;;
    *) die "creating the user failed (exit $rc); check that the keycloak container is running" ;;
  esac
  cat <<EOF

install: user created. Sign in at https://$(env_value MAGNET_DOMAIN)/ with:
  username:            $email
  temporary password:  $pw
This password is shown ONCE and is not stored anywhere. Keycloak asks for a new password at the first login.
It is now in this terminal's scrollback: clear it after you have signed in.
EOF
  # A new account waits for approval unless its verified email is a listed admin (see render step above).
  if ! printf ',%s,' "$(env_value MAGNET_ADMIN_EMAILS | tr 'A-Z' 'a-z' | tr -d ' ')" | grep -qF ",$email,"; then
    cat <<EOF

Note: $email is not in MAGNET_ADMIN_EMAILS in $ENV_FILE, so its first sign-in creates a Magnet account that
waits for approval by an admin. To approve it yourself, add the address to MAGNET_ADMIN_EMAILS and restart
platform-api and agent-registry (docker compose ... up -d). See docs/development.md, "Sign-in and approval".
EOF
  fi
}

# ---- local mode -------------------------------------------------------------------------------------------------
# `deploy/install.sh local`: one machine, one user, the browser on the same machine. In this order:
#   1. Preflight (every problem is listed at once; nothing is written or started if there is one): Linux, x86-64 or
#      ARM, Docker with a reachable daemon, Compose v2.20+, /dev/kvm (unless --no-kvm), the VM image for the agent
#      computers, disk, memory, and every host port the stack publishes free.
#   2. deploy/env-gen.sh --mode local: writes .env with every secret on the first run; on a later run it adds only the
#      keys that are missing and never changes a value.
#   3. docker compose up -d (production overlay, no proxy overlay), then deploy/status.sh --local --wait.
# The stack is Compose production mode on loopback (docs/self-hosting.md, "Compose production mode"): single user,
# plain HTTP on localhost, OIDC_ALLOW_INSECURE_HTTP=1 for that reason. Not for a server other people reach.
LOCAL_COMPOSE_FLAGS=(--env-file .env --env-file deploy/compose/production.env -f docker-compose.yml)
# Every host port docker-compose.yml and deploy/compose/services.generated.yml publish (on 127.0.0.1).
# scripts/install-local.test.mjs compares this list with the Compose files, so a new published port that is not
# listed here fails the test.
LOCAL_PORTS="4000 4010 4030 4040 4050 4060 4070 4080 4090 4100 4101 4102 4103 4200 4210 4220 4240 5173 5432 7233 8080 8210 9000 9001"
LOCAL_KVM_DEVICE="${MAGNET_KVM_DEVICE:-/dev/kvm}" # a test hook; leave it unset on a real host
LOCAL_MIN_COMPOSE="2.20" # docker-compose.yml uses `include:`

local_compose() { (cd "$ROOT" && docker compose "${LOCAL_COMPOSE_FLAGS[@]}" "$@"); }

# Host ports that something listens on, one per line, from ss. Empty when none.
listening_ports() { ss -ltn 2>/dev/null | awk 'NR > 1 {print $4}' | sed -E 's/.*[:.]([0-9]+)$/\1/' | sort -un; }

# Appends one problem line to PROBLEMS (a global of local_preflight).
problem() { PROBLEMS+=("$*"); }

# Does version $1 (like 2.29.1 or v2.29.1-desktop.1) satisfy the minimum $2 (major.minor)? An unparsable version counts
# as yes: an unknown version must not block an install that would work.
version_at_least() {
  local v="${1#v}" min="$2" vmaj vmin
  [[ "$v" =~ ^([0-9]+)\.([0-9]+) ]] || return 0
  vmaj="${BASH_REMATCH[1]}" vmin="${BASH_REMATCH[2]}"
  [ "$vmaj" -gt "${min%%.*}" ] || { [ "$vmaj" -eq "${min%%.*}" ] && [ "$vmin" -ge "${min#*.}" ]; }
}

# The VM image the computer-runtime container mounts: <dir>/<version>/{rootfs.ext4,vmlinux}. The dir is
# AGENT_VM_IMAGE_DIR (relative to deploy/compose/), else ./.agent-vm-image; the version is VM_IMAGE_VERSION, else dev.
# Both come from the environment or an existing .env.
local_vm_image_dir() {
  local dir="${AGENT_VM_IMAGE_DIR:-}" ver="${VM_IMAGE_VERSION:-}"
  [ -n "$dir" ] || { [ ! -f "$ENV_FILE" ] || dir="$(env_value AGENT_VM_IMAGE_DIR)"; }
  [ -n "$ver" ] || { [ ! -f "$ENV_FILE" ] || ver="$(env_value VM_IMAGE_VERSION)"; }
  [ -n "$dir" ] || dir="$ROOT/.agent-vm-image"
  case "$dir" in /*) ;; *) dir="$ROOT/deploy/compose/$dir" ;; esac
  printf '%s/%s' "$dir" "${ver:-dev}"
}

# Runs every check and records every problem in PROBLEMS, so one run tells the whole story. $1 kvm (yes|no).
# Returns 1 when there is a problem.
local_preflight() {
  local kvm="$1" arch kernel docker_ok=0 ver img
  PROBLEMS=()
  kernel="$(uname -s 2>/dev/null || true)"
  if [ "$kernel" != Linux ]; then
    problem "this machine runs '${kernel:-an unknown system}'. The local install is for Linux for now (Mac and Windows are not supported yet)."
  fi
  arch="$(uname -m 2>/dev/null || true)"
  case "$arch" in
    x86_64 | amd64) ;;
    aarch64 | arm64)
      if [ "$kvm" = yes ]; then
        problem "this is an ARM machine ('$arch'). The stack runs, but the agent computer image is x86-64 only today, so agent computers cannot start here. Run again with --no-kvm to install without agent computers."
      fi ;;
    *) problem "this machine is '${arch:-unknown}'; only x86-64 and ARM 64-bit (aarch64) are supported." ;;
  esac

  if ! command -v docker >/dev/null 2>&1; then
    problem "docker is not installed. Install Docker Engine (https://docs.docker.com/engine/install/) and run this again."
  elif ! docker info >/dev/null 2>&1; then
    problem "docker is installed but this user cannot use it. Start the daemon (systemctl start docker) and add yourself to the docker group (sudo usermod -aG docker \$USER, then log in again)."
  else
    docker_ok=1
  fi
  if [ "$docker_ok" = 1 ]; then
    if ! docker compose version >/dev/null 2>&1; then
      problem "the Docker Compose v2 plugin is missing ('docker compose version' fails). Install docker-compose-plugin."
    else
      ver="$(docker compose version --short 2>/dev/null || true)"
      version_at_least "$ver" "$LOCAL_MIN_COMPOSE" \
        || problem "Docker Compose $ver is too old: docker-compose.yml needs $LOCAL_MIN_COMPOSE or newer. Update the Compose plugin."
    fi
  fi

  if [ "$kvm" = yes ]; then
    if [ ! -e "$LOCAL_KVM_DEVICE" ]; then
      problem "$LOCAL_KVM_DEVICE is missing: agent computers are real VMs and need KVM. Enable virtualisation in the BIOS or the VM settings (nested virtualisation on a cloud server), or run again with --no-kvm to install without agent computers."
    elif [ ! -r "$LOCAL_KVM_DEVICE" ] || [ ! -w "$LOCAL_KVM_DEVICE" ]; then
      problem "this user cannot read and write $LOCAL_KVM_DEVICE. Add yourself to the kvm group (sudo usermod -aG kvm \$USER, then log in again), or run again with --no-kvm."
    fi
    img="$(local_vm_image_dir)"
    if [ ! -f "$img/rootfs.ext4" ] || [ ! -f "$img/vmlinux" ]; then
      problem "no agent VM image at $img (rootfs.ext4 and vmlinux). There is no downloadable image yet: build one (pnpm vm:image:dev, see deploy/agent-vm/firecracker/README.md) or run again with --no-kvm to install without agent computers."
    fi
  fi

  local free_gib mem_mib
  free_gib="$(df -Pk "$ROOT" 2>/dev/null | awk 'NR==2 {print int($4/1048576)}')"
  if [[ "$free_gib" =~ ^[0-9]+$ ]] && [ "$free_gib" -lt "$MIN_DISK_GIB" ]; then
    problem "only ${free_gib} GiB free in $ROOT, need $MIN_DISK_GIB (an estimate, not measured yet)."
  fi
  mem_mib="$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || true)"
  if [[ "$mem_mib" =~ ^[0-9]+$ ]] && [ "$mem_mib" -lt "$MIN_MEM_MIB" ]; then
    problem "only ${mem_mib} MiB of memory, need $MIN_MEM_MIB (an estimate, not measured yet)."
  fi

  # A stack of this checkout that is already up holds its own ports: that is an upgrade, not a clash. Old volumes
  # count only without an .env: with one they belong to this install; without one an old realm would keep its sign-up.
  if [ "$docker_ok" = 1 ] && [ -f "$ENV_FILE" ] && [ -n "$(local_compose ps -q 2>/dev/null || true)" ]; then
    say "the stack of this checkout is already running: skipping the port check (this is an upgrade)"
  else
    if ! command -v ss >/dev/null 2>&1; then
      problem "ss (the iproute2 package) is not installed, so the ports cannot be checked."
    else
      local busy="" p listening
      listening="$(listening_ports)"
      for p in $LOCAL_PORTS; do
        if grep -qx "$p" <<<"$listening"; then busy="$busy $p"; fi
      done
      if [ -n "$busy" ]; then
        problem "these ports are already in use on this machine:$busy. The stack publishes them on 127.0.0.1: stop what uses them (ss -ltnp shows the program), then run this again."
      fi
    fi
    if [ "$docker_ok" = 1 ] && [ ! -f "$ENV_FILE" ]; then
      local vol_msg
      vol_msg="$( (check_no_old_volumes) 2>&1 || true)"
      [ -z "$vol_msg" ] || problem "${vol_msg#install: }"
    fi
  fi

  [ "${#PROBLEMS[@]}" -eq 0 ]
}

local_main() {
  local kvm=yes pull=0 build=0 image_tag="" preflight_only=0 no_start=0 wait_s="${MAGNET_LOCAL_WAIT_S:-900}"
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --no-kvm) kvm=no; shift ;;
      --pull) pull=1; shift ;;
      --build) build=1; shift ;;
      --image-tag) [ "$#" -ge 2 ] || die "--image-tag needs a value"; image_tag="$2"; shift 2 ;;
      --image-tag=*) image_tag="${1#--image-tag=}"; shift ;;
      --preflight-only) preflight_only=1; shift ;;
      --no-start) no_start=1; shift ;;
      --no-wait) wait_s=0; shift ;;
      -h | --help) sed -n '2,/^# What it does/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      *) die "unknown option '$1' for local (see --help)" ;;
    esac
  done
  [[ "$wait_s" =~ ^[0-9]{1,4}$ ]] || die "MAGNET_LOCAL_WAIT_S must be a number of seconds"
  [ "$preflight_only" = 0 ] || [ "$no_start" = 0 ] || die "--preflight-only and --no-start cannot be combined"
  [ "$pull" = 0 ] || [ "$build" = 0 ] || die "--pull and --build cannot be combined (--build builds every image from this checkout)"
  # images: pull (the published images of a tag, required), auto (published images of this checkout when there are
  # any, else build) or build.
  local images=auto auto_tag=""
  if [ "$pull" = 1 ]; then
    images=pull
    [ -n "$image_tag" ] || image_tag="${MAGNET_IMAGE_TAG:-}"
    validate_image_tag "$image_tag"
  else
    [ -z "$image_tag" ] || die "--image-tag only goes with --pull"
    [ "$build" = 0 ] || images=build
  fi
  if [ -f "$ENV_FILE" ] && [ -n "$(env_value MAGNET_DOMAIN)" ]; then
    die "$ENV_FILE is a domain install (MAGNET_DOMAIN is set). 'local' is a different install: use another checkout for it. Nothing was changed."
  fi

  if ! local_preflight "$kvm"; then
    local pr
    echo "install: the preflight found ${#PROBLEMS[@]} problem(s); nothing was written and nothing was started:" >&2
    for pr in "${PROBLEMS[@]}"; do echo "  - $pr" >&2; done
    exit 1
  fi
  say "preflight: ok"
  # Which images, said before anything is pulled or written (and by --preflight-only, which pulls nothing).
  case "$images" in
    pull) say "images: the published images of tag $image_tag (--pull)" ;;
    build) say "images: building every image from this checkout (--build)" ;;
    auto)
      if auto_tag="$(auto_image_tag)"; then
        say "images: trying the published images of tag $auto_tag; if they cannot be pulled this falls back to building every image from this checkout"
      else
        say "images: building every image from this checkout: $auto_tag"
        auto_tag=""
        images=build
      fi ;;
  esac
  [ "$preflight_only" = 0 ] || exit 0

  # Pull before anything is written: a failed required pull stops with nothing written; a failed automatic pull
  # falls back to a build and records no tag.
  local pulled=0
  case "$images" in
    pull)
      check_tag_matches_checkout "$image_tag"
      pull_images "$image_tag" --with-web-app
      pulled=1 ;;
    auto)
      image_tag="$auto_tag"
      if pull_images "$image_tag" --with-web-app --soft; then
        pulled=1
      else
        say "the published images of $image_tag are not available (not published for this commit yet, no network, or private and not logged in: docker login ghcr.io with a read:packages token). Building every image from this checkout instead (the first build takes a while); --build skips this attempt next time."
      fi ;;
  esac
  local -a gen=(--file "$ENV_FILE" --mode local)
  [ "$kvm" != no ] || gen+=(--no-kvm)
  [ "$pulled" = 0 ] || gen+=(--image-tag "$image_tag")
  [ -f "$ROOT/deploy/env-gen.sh" ] || die "missing $ROOT/deploy/env-gen.sh"
  bash "$ROOT/deploy/env-gen.sh" "${gen[@]}" || die "deploy/env-gen.sh failed (message above)"
  [ "$pulled" = 0 ] || pin_env_image_tag "$image_tag"
  [ "$no_start" = 0 ] || { say "--no-start: nothing started"; exit 0; }

  if [ "$pulled" = 1 ]; then
    # Every Magnet image is here, web-app included: it reads its URLs from .env when the container starts. `up`
    # still builds the few local-only helper images (tls-init, the spire ones) that no registry holds.
    say "starting the stack with the published images"
    local_compose up -d
  else
    local pinned
    pinned="$(env_value MAGNET_IMAGE_TAG)"
    [ -z "$pinned" ] || say "note: $ENV_FILE keeps MAGNET_IMAGE_TAG=$pinned (an earlier pull), so the images built now are tagged $pinned. Remove that line to go back to plain local images."
    say "starting the stack (the first build takes a while)"
    local_compose up -d --build
  fi
  if [ "$wait_s" -gt 0 ]; then
    say "waiting up to ${wait_s}s for every service to be healthy"
    bash "$ROOT/deploy/status.sh" --local --wait "$wait_s" \
      || die "the stack started but is not healthy yet. Read the lines above, check again with: deploy/status.sh --local --wait 300"
  fi
  cat <<EOF

install: local install done. Open http://localhost:5173/ in a browser on this machine.
  - Create your account on the sign-in page (Register) RIGHT AWAY, before anything else reaches this machine. The
    FIRST account of this install becomes its admin and is approved at once; every later account waits for that
    admin's approval (Settings, admin). On a shared host (other people can open this machine's ports, or share the
    browser's network) do it now: whoever registers first gets the admin role, and it is never given back.
  - Check the stack at any time:  deploy/status.sh --local
  - Upgrade: update the checkout, then run  deploy/install.sh local  again; it adds only the .env keys that are new.
  - $ENV_FILE holds every secret of this install and the only copy of TEMPORAL_PAYLOAD_KEY: back it up.
EOF
}

main() {
  if [ "${1:-}" = local ]; then shift; local_main "$@"; return; fi
  local domain="" kvm=yes render_only=0 verify_only=0 render_realm_only=0 skip_dns=0 public_ip="" pull=0 image_tag=""
  local create_user=0 create_user_name_set=0 create_user_email="" create_user_name=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --domain) [ "$#" -ge 2 ] || die "--domain needs a value"; domain="$2"; shift 2 ;;
      --domain=*) domain="${1#--domain=}"; shift ;;
      --public-ip) [ "$#" -ge 2 ] || die "--public-ip needs a value"; public_ip="$2"; shift 2 ;;
      --no-kvm) kvm=no; shift ;;
      --pull) pull=1; shift ;;
      --image-tag) [ "$#" -ge 2 ] || die "--image-tag needs a value"; image_tag="$2"; shift 2 ;;
      --image-tag=*) image_tag="${1#--image-tag=}"; shift ;;
      --create-user) [ "$#" -ge 2 ] || die "--create-user needs an email address"; create_user=1; create_user_email="$2"; shift 2 ;;
      --create-user=*) create_user=1; create_user_email="${1#--create-user=}"; shift ;;
      --name) [ "$#" -ge 2 ] || die "--name needs a value"; create_user_name_set=1; create_user_name="$2"; shift 2 ;;
      --name=*) create_user_name_set=1; create_user_name="${1#--name=}"; shift ;;
      --skip-dns-check) skip_dns=1; shift ;;
      --render-only) render_only=1; shift ;;
      --verify) verify_only=1; shift ;;
      --render-realm) render_realm_only=1; shift ;;
      -h | --help) sed -n '2,/^# What it does/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      *) die "unknown option '$1' (see --help)" ;;
    esac
  done

  if [ "$create_user" = 1 ]; then
    [ "$render_only" = 0 ] && [ "$verify_only" = 0 ] && [ "$render_realm_only" = 0 ] \
      || die "--create-user needs a running stack; it cannot be combined with --render-only, --verify or --render-realm"
    validate_email "$create_user_email"
    [ "$create_user_name_set" = 0 ] || validate_name "$create_user_name"
  elif [ "$create_user_name_set" = 1 ]; then
    die "--name only goes with --create-user"
  fi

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

  if [ "$create_user" = 1 ] && [ -z "$domain" ]; then
    # Only the user, on the running install of this checkout.
    [ "$pull" = 0 ] && [ -z "$image_tag" ] || die "--pull and --image-tag are for an install; --create-user alone only adds a user"
    [ -f "$ENV_FILE" ] || die "no $ENV_FILE: there is no install here. Run the install first, or give --domain to install and create the user in one go."
    create_user "$create_user_email" "$create_user_name" "${MAGNET_CREATE_USER_WAIT_S:-120}"
    exit 0
  fi

  validate_domain "$domain"
  if [ "$pull" = 1 ]; then
    [ -n "$image_tag" ] || image_tag="${MAGNET_IMAGE_TAG:-}"
    validate_image_tag "$image_tag"
  else
    [ -z "$image_tag" ] || die "--image-tag only goes with --pull"
    image_tag=""
  fi
  [ ! -e "$ENV_FILE" ] || die "$ENV_FILE already exists, so this looks like a second run, and this script never overwrites secrets. To finish a start that failed: deploy/status.sh --wait 300, then read the log of any service marked FAIL. To start over (only if you have no data to keep): deploy/uninstall.sh --purge --no-backup, then run the installer again. To check the file: deploy/install.sh --verify --domain $domain. Nothing was changed."
  if [ "$render_only" = 0 ]; then
    check_prereqs "$kvm"
    [ "$skip_dns" = 1 ] || check_dns "$domain" "$public_ip"
    if [ "$pull" = 1 ]; then
      check_tag_matches_checkout "$image_tag"
      pull_images "$image_tag"
    fi
  fi

  render_env "$domain" "$kvm" "$image_tag"
  if [ "$create_user" = 1 ]; then
    # A new account stays `pending` unless its VERIFIED email is in MAGNET_ADMIN_EMAILS (migration 0251), and
    # the stack that is about to start reads this file, so the first user is approved at the first sign-in.
    printf '\n# --create-user: this address is a Magnet admin (approved at first sign-in).\nMAGNET_ADMIN_EMAILS=%s\n' \
      "$(printf '%s' "$create_user_email" | tr 'A-Z' 'a-z')" >>"$ENV_FILE"
  fi
  render_realm "$domain"
  verify_install "$domain"
  say "wrote $ENV_FILE (mode 600) and $REALM_OUT"
  if [ "$render_only" = 1 ]; then
    say "--render-only: nothing started"
    exit 0
  fi

  cd "$ROOT"
  local -a compose=(docker compose --env-file .env --env-file deploy/compose/production.env
    -f docker-compose.yml -f deploy/compose/proxy.yml)
  if [ "$pull" = 1 ]; then
    # The Magnet images are already here. Build only web-app (the domain is baked in) and let `up` build the few
    # local-only helper images (tls-init and the spire ones, which are not on any registry) when they are missing.
    say "building the web-app image for $domain (the other images were pulled)"
    "${compose[@]}" build web-app
    say "starting the stack"
    "${compose[@]}" up -d
  else
    say "starting the stack (the first build takes a while)"
    "${compose[@]}" up -d --build
  fi
  local first_user_step
  first_user_step="  1. Sign-up is off, so you need a first user. On this server, run:
       deploy/install.sh --create-user you@example.com --name \"Your Name\"
     It prints a temporary password once. Do not save the output to a file.
     Or use the Keycloak admin console. First do the one-time step in deploy/proxy/README.md (\"Sign in to the
     admin console\"): without it the console sends you to https://auth.$domain, which the proxy does not serve.
     Then open an SSH tunnel:
       ssh -L 8080:127.0.0.1:8080 <this server>   then   http://localhost:8080
     Sign in as KEYCLOAK_ADMIN_USER with KEYCLOAK_ADMIN_PASSWORD (both in $ENV_FILE; do not print the whole file,
     it holds every secret), realm \"magnet\", Users > Add user."
  if [ "$create_user" = 1 ]; then
    # The stack was only just started: Keycloak may still be coming up, so this waits for it. If it fails, the
    # stack is still up and the message says how to retry.
    say "stack started; creating the first user (waits for Keycloak)"
    create_user "$create_user_email" "$create_user_name" "${MAGNET_CREATE_USER_WAIT_S:-300}"
    first_user_step="  1. The first user was created above."
  fi
  cat <<EOF

install: started. Open https://$domain/ once the certificates are issued (a minute or two).

Next, by hand:
$first_user_step
  2. Check that every service came up (run again any time):  deploy/status.sh --wait 300
     From ANOTHER host check the install from outside:  deploy/acceptance.sh --domain $domain
  3. Make an ENCRYPTED backup: $ENV_FILE is the only copy of the secrets, and a plain copy of it is not a backup.
     a. On YOUR computer, not this server, with age 1.3.0 or newer (https://github.com/FiloSottile/age/releases;
        the age package of some distributions is older, so check "age --version"), run:
          age-keygen -pq -o magnet-backup-key.txt
        Keep that file in a password manager. Put the public key it prints (it starts with age1pq1) in a file
        called public-key.txt.
     b. Copy public-key.txt to this server, then run:
          deploy/backup/backup.sh --recipient-file public-key.txt --out DIR
        The stack stops while it copies and starts again. Details: deploy/backup/README.md, "Back up".
EOF
}

main "$@"
