#!/usr/bin/env bash
# The .env generator: creates the secrets and keys of a Magnet install on the first run and, on an upgrade, adds only
# the keys that are missing. It never changes a value that is already there.
#
#   deploy/env-gen.sh [--file PATH] [--mode local|domain] [--domain NAME] [--no-kvm] [--image-tag TAG] [--check]
#   deploy/env-gen.sh --help
#
#   --file PATH      the env file (default: .env in the checkout). Written with mode 600.
#   --mode local     one machine, everything on http://localhost (ports 5173, 4000, 4010 and 8080); no proxy, no TLS.
#   --mode domain    the public install of deploy/install.sh --domain: every URL derives from MAGNET_DOMAIN.
#                    Without --mode: the mode of the file when it exists (MAGNET_DOMAIN in it means domain),
#                    otherwise domain when --domain is given and local when it is not.
#   --domain NAME    the domain, domain mode only. For an existing file it must be the MAGNET_DOMAIN already there.
#   --no-kvm         add VM_DRIVER=fake and COMPUTER_VMS_AVAILABLE=false (agents get no computer tools).
#   --image-tag TAG  add MAGNET_IMAGE_TAG=TAG (the prebuilt images of that tag).
#   --check          write nothing: print the names of the missing keys and exit 1 when there are any.
#
# What it does:
#   No file yet            writes every key: random secrets (hex or base64 from /dev/urandom), the fixed names and
#                          the URLs of the mode. Mode 600, written to a temporary file and moved into place.
#   File exists (upgrade)  a key that has no line, or an empty `KEY=` line, gets its value (a secret a new random one).
#                          A line with a value is never changed. Every other line stays byte for byte as it is, in its
#                          place; new keys are appended under one comment line; an empty line is filled in place.
#                          A line that starts with # does not count as setting a key. A few keys may be empty on
#                          purpose (OIDC_ALLOW_INSECURE_HTTP, MAGNET_RESTART_POLICY, VAULT_REVOKE_SHARED_TOKEN): they
#                          are added only when no line names them, and never touched when it does.
#   Output                 key NAMES only, never a value. Run it again right away: it changes nothing.
#
# Keys that change behaviour on an existing stack (MAGNET_RESTART_POLICY, VAULT_REVOKE_SHARED_TOKEN, in local mode
# MAGNET_FIRST_USER_ADMIN, and in domain mode OIDC_ALLOW_INSECURE_HTTP) are written when the file is created and never added by an upgrade.
# The key list matches the one deploy/install.sh writes for --domain (scripts/env-gen.test.mjs compares them).
# Needs bash, od, base64, mktemp and coreutils. Not run against a real Docker host yet.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

die() { echo "env-gen: $*" >&2; exit 1; }
say() { echo "env-gen: $*"; }

rand_hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
rand_b64() { head -c "$1" /dev/urandom | base64 | tr -d '\n'; }

# Same rule as deploy/install.sh validate_domain: it is written into URLs and image build arguments.
validate_domain() {
  local d="$1"
  [ -n "$d" ] || die "--mode domain needs --domain (for example --domain magnet.example.com)"
  [ "${#d}" -le 240 ] || die "the domain is too long"
  [[ "$d" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] \
    || die "domain '$d' is not a plain lowercase DNS name (no scheme, port, path, wildcard, trailing dot, IP address or single label; at least two labels)"
}

# Same rule as deploy/install.sh validate_image_tag.
validate_image_tag() {
  local t="$1"
  case "$(printf '%s' "$t" | tr 'A-Z' 'a-z')" in
    '' | dev | latest) die "image tag '$t' is not a pinned release (empty, dev and latest are the local-build defaults)" ;;
  esac
  [[ "$t" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "image tag '$t' is not a valid Docker tag (letters, digits, _ . -; at most 128 characters)"
}

FILE=""
FILE_EXISTS=0
# Last value a line of the file gives to $1 (compose and dotenv take the last one); empty when there is none.
# A line sets the key the way Compose's dotenv reads it: optional leading blanks, an optional `export `, blanks, then
# `=` or `:` (Compose accepts `KEY: value` as well as `KEY=value`).
# Keys are plain [A-Z0-9_] names, so they go into the pattern as they are.
key_line_re() { printf '^[[:space:]]*(export[[:space:]]+)?%s[[:space:]]*[=:]' "$1"; }
file_value() { { grep -E "$(key_line_re "$1")" "$FILE" || true; } | tail -n 1 | sed -E "s/$(key_line_re "$1")[[:space:]]*//"; }
file_has() { grep -qE "$(key_line_re "$1")" "$FILE"; }

# What this run will do, filled by want_key: names only, in the order of the catalogue.
ADD_KEYS=()
ADD_VALUES=()
FILL_KEYS=() # secret keys whose empty line is replaced in place
FILL_VALUES=()

# want_key NAME KIND SPEC : KIND is
#   secret  random value, SPEC is hex:N (N random bytes as hex) or b64:N (a Temporal payload key, k1:<base64>)
#   fixed   SPEC is the value
# and the key is set when it is absent or empty (a name or secret Compose requires with `:?set in .env` is useless
# empty). Two more kinds for values that may be empty on purpose, both SPEC the value:
#   absent  only when no line sets the key
#   create  only when the file is new (never added by an upgrade)
want_key() {
  local key="$1" kind="$2" spec="$3" value
  case "$kind" in
    secret | fixed)
      if [ "$FILE_EXISTS" = 1 ] && file_has "$key" && [ -n "$(file_value "$key")" ]; then return 0; fi
      ;;
    absent) if [ "$FILE_EXISTS" = 1 ] && file_has "$key"; then return 0; fi ;;
    create) if [ "$FILE_EXISTS" = 1 ]; then return 0; fi ;;
    *) die "internal error: unknown kind '$kind'" ;;
  esac
  case "$kind:$spec" in
    secret:hex:*) value="$(rand_hex "${spec#hex:}")" ;;
    secret:b64:*) value="k1:$(rand_b64 "${spec#b64:}")" ;;
    secret:*) die "internal error: unknown secret kind '$spec' for $key" ;;
    *) value="$spec" ;;
  esac
  if [ "$FILE_EXISTS" = 1 ] && file_has "$key"; then
    FILL_KEYS+=("$key")
    FILL_VALUES+=("$value")
  else
    ADD_KEYS+=("$key")
    ADD_VALUES+=("$value")
  fi
}

# The catalogue. Order is the order of a new file.
build_catalogue() {
  local mode="$1" d="$2" kvm="$3" tag="$4" v
  if [ "$mode" = domain ]; then
    local auth="https://auth.$d"
    want_key MAGNET_DOMAIN fixed "$d"
    want_key MAGNET_RESTART_POLICY create unless-stopped
    want_key MAGNET_REALM_DIR fixed ./deploy/rendered/realm
    [ -z "$tag" ] || want_key MAGNET_IMAGE_TAG fixed "$tag"
    want_key KC_HOSTNAME fixed "$auth"
    want_key KC_HOSTNAME_ADMIN fixed http://localhost:8080
    want_key OIDC_ISSUER fixed "$auth/realms/magnet"
    want_key OIDC_AUDIENCE fixed magnet-api
    want_key OIDC_DISCOVERY_URL fixed "$auth/realms/magnet"
    want_key OIDC_JWKS_URL fixed "$auth/realms/magnet/protocol/openid-connect/certs"
    want_key OIDC_ALLOW_INSECURE_HTTP create ""
    want_key WEB_ORIGIN fixed "https://$d"
    want_key OAUTH_REDIRECT_URI fixed "https://$d/oauth/callback"
    want_key VITE_OIDC_ISSUER fixed "$auth/realms/magnet"
    want_key VITE_OIDC_CLIENT_ID fixed magnet-web
    want_key VITE_PLATFORM_API_URL fixed "https://api.$d"
    want_key VITE_PLATFORM_WS_URL fixed "wss://api.$d"
    want_key VITE_EVENT_INGESTION_URL fixed "https://events.$d"
  else
    local kc=http://localhost:8080
    want_key MAGNET_RESTART_POLICY create unless-stopped
    [ -z "$tag" ] || want_key MAGNET_IMAGE_TAG fixed "$tag"
    # Compose Keycloak is plain HTTP on the loopback port; production mode refuses http OIDC URLs unless this is 1
    # (deploy/compose/production.env). Safe here only because every port is bound to 127.0.0.1.
    want_key KC_HOSTNAME fixed "$kc"
    want_key OIDC_ISSUER fixed "$kc/realms/magnet"
    want_key OIDC_AUDIENCE fixed magnet-api
    want_key OIDC_ALLOW_INSECURE_HTTP absent 1
    # The first account of a local install is its admin (migration 0327). Written for a NEW file only, like
    # MAGNET_RESTART_POLICY: an upgrade never switches an access rule on. Never written in domain mode.
    want_key MAGNET_FIRST_USER_ADMIN create 1
    want_key WEB_ORIGIN fixed http://localhost:5173
    want_key OAUTH_REDIRECT_URI fixed http://localhost:5173/oauth/callback
    want_key VITE_OIDC_ISSUER fixed "$kc/realms/magnet"
    want_key VITE_OIDC_CLIENT_ID fixed magnet-web
    want_key VITE_PLATFORM_API_URL fixed http://localhost:4000
    want_key VITE_PLATFORM_WS_URL fixed ws://localhost:4000
    want_key VITE_EVENT_INGESTION_URL fixed http://localhost:4010
  fi
  want_key POSTGRES_USER fixed postgres
  want_key POSTGRES_PASSWORD secret hex:24
  for v in TEMPORAL KEYCLOAK MAGNET EVENT_INGESTION PLATFORM_API RUNTIME AGENT_WORKER MEMORY_ENGINE \
    AGENT_REGISTRY TASK_SCHEDULER COMPUTER_RUNTIME TOOL_REGISTRY POLICY_GUARD; do
    want_key "${v}_DB_PASSWORD" secret hex:24
  done
  want_key KEYCLOAK_ADMIN_USER fixed magnet-admin
  want_key KEYCLOAK_ADMIN_PASSWORD secret hex:24
  for v in VAULT_DEV_ROOT_TOKEN VAULT_MODEL_GATEWAY_TOKEN VAULT_OAUTH_BROKER_TOKEN VAULT_EGRESS_PROXY_TOKEN; do
    want_key "$v" secret hex:24
  done
  want_key VAULT_REVOKE_SHARED_TOKEN create 1
  want_key MINIO_ROOT_USER fixed magnetminio
  want_key MINIO_ROOT_PASSWORD secret hex:24
  for v in PLATFORM_API AGENT_WORKER COMPUTER_RUNTIME MEMORY_ENGINE; do
    want_key "MINIO_${v}_PASSWORD" secret hex:24
  done
  want_key COMPUTER_TICKET_SECRET secret hex:32
  want_key TEMPORAL_PAYLOAD_KEY secret b64:32
  if [ "$kvm" = no ]; then
    want_key VM_DRIVER fixed fake
    want_key COMPUTER_VMS_AVAILABLE fixed false
  fi
}

# Replace the value of the last line that sets $2 in file $1 with $3. The value goes in through the environment,
# so awk never reads it as an escape sequence.
replace_last() {
  local f="$1" key="$2" value="$3" n
  n="$({ grep -nE "$(key_line_re "$key")" "$f" || true; } | tail -n 1 | cut -d: -f1)"
  [ -n "$n" ] || die "internal error: no line for $key"
  # Keep what the line had before the value (an `export ` prefix, blanks, the `=` or `:`), so only the value changes.
  # The blanks are [[:space:]] as in key_line_re (grep found the line with it): that class also covers form feed and
  # vertical tab, which a literal [ \t] does not. A line awk cannot match stops the run: a value without its key
  # name would be written otherwise.
  KEY="$key" VAL="$value" awk -v n="$n" 'NR == n { if (!match($0, "^[[:space:]]*(export[[:space:]]+)?" ENVIRON["KEY"] "[[:space:]]*[=:]")) exit 3; print substr($0, 1, RLENGTH) ENVIRON["VAL"]; next } { print }' "$f" >"$f.new" \
    || die "internal error: cannot rewrite the line of $key"
  mv "$f.new" "$f"
}

main() {
  local mode="" domain="" kvm=yes tag="" tag_given=0 check=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --file) [ "$#" -ge 2 ] || die "--file needs a value"; FILE="$2"; shift 2 ;;
      --file=*) FILE="${1#--file=}"; shift ;;
      --mode) [ "$#" -ge 2 ] || die "--mode needs a value"; mode="$2"; shift 2 ;;
      --mode=*) mode="${1#--mode=}"; shift ;;
      --domain) [ "$#" -ge 2 ] || die "--domain needs a value"; domain="$2"; shift 2 ;;
      --domain=*) domain="${1#--domain=}"; shift ;;
      --no-kvm) kvm=no; shift ;;
      --image-tag) [ "$#" -ge 2 ] || die "--image-tag needs a value"; tag="$2"; tag_given=1; shift 2 ;;
      --image-tag=*) tag="${1#--image-tag=}"; tag_given=1; shift ;;
      --check) check=1; shift ;;
      -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      *) die "unknown option '$1' (see --help)" ;;
    esac
  done
  [ -n "$FILE" ] || FILE="$ROOT/.env"
  case "$mode" in '' | local | domain) ;; *) die "--mode must be local or domain, not '$mode'" ;; esac
  [ "$tag_given" = 0 ] || validate_image_tag "$tag"

  local file_domain=""
  if [ -e "$FILE" ]; then
    [ -f "$FILE" ] && [ ! -L "$FILE" ] || die "$FILE is not a regular file"
    FILE_EXISTS=1
    file_domain="$(file_value MAGNET_DOMAIN)"
  else
    [ -d "$(dirname "$FILE")" ] || die "the directory of $FILE does not exist"
  fi

  # The mode: an existing file decides, an explicit --mode must agree with it.
  local file_mode=""
  if [ "$FILE_EXISTS" = 1 ]; then
    if [ -n "$file_domain" ]; then file_mode=domain; else file_mode=local; fi
    [ -z "$mode" ] || [ "$mode" = "$file_mode" ] \
      || die "$FILE is a $file_mode install but --mode $mode was given; nothing was changed"
    mode="$file_mode"
  elif [ -z "$mode" ]; then
    if [ -n "$domain" ]; then mode=domain; else mode=local; fi
  fi
  if [ "$mode" = local ]; then
    [ -z "$domain" ] || die "--domain only goes with domain mode"
  else
    if [ -n "$file_domain" ]; then
      [ -z "$domain" ] || [ "$domain" = "$file_domain" ] || die "--domain '$domain' is not the MAGNET_DOMAIN of $FILE ('$file_domain'): a new domain changes the issuer and is a new install; nothing was changed"
      domain="$file_domain"
    fi
    validate_domain "$domain"
  fi

  build_catalogue "$mode" "$domain" "$kvm" "$tag"
  local total=$(( ${#ADD_KEYS[@]} + ${#FILL_KEYS[@]} ))

  if [ "$check" = 1 ]; then
    if [ "$total" = 0 ]; then say "$FILE has every key"; exit 0; fi
    say "$FILE is missing: ${ADD_KEYS[*]:-} ${FILL_KEYS[*]:-}"
    exit 1
  fi

  if [ "$FILE_EXISTS" = 1 ] && [ "$total" = 0 ]; then
    # The file holds every secret of the install: tighten a loose mode (a hand-copied .env.example is 644) even
    # when no key is missing. The content is not touched.
    chmod 600 "$FILE" || die "cannot set mode 600 on $FILE"
    say "$FILE already has every key; nothing was changed (mode 600)"
    exit 0
  fi

  local tmp i
  tmp="$(mktemp "$FILE.XXXXXX")"
  trap 'rm -f "$tmp" "$tmp.new"' EXIT
  chmod 600 "$tmp"
  if [ "$FILE_EXISTS" = 1 ]; then
    cat "$FILE" >"$tmp"
    # An unfinished last line would swallow the first new key.
    [ ! -s "$tmp" ] || [ -z "$(tail -c 1 "$tmp")" ] || printf '\n' >>"$tmp"
    for i in "${!FILL_KEYS[@]}"; do replace_last "$tmp" "${FILL_KEYS[$i]}" "${FILL_VALUES[$i]}"; done
    if [ "${#ADD_KEYS[@]}" -gt 0 ]; then
      printf '\n# Added by deploy/env-gen.sh on %s: keys that were missing. Existing values were not changed.\n' "$(date -u +%F)" >>"$tmp"
    fi
  else
    {
      echo "# Written by deploy/env-gen.sh ($mode install). Mode 600: it holds every secret of this install,"
      echo "# and the only copy of TEMPORAL_PAYLOAD_KEY. Back it up with deploy/backup/backup.sh."
    } >"$tmp"
  fi
  for i in "${!ADD_KEYS[@]}"; do printf '%s=%s\n' "${ADD_KEYS[$i]}" "${ADD_VALUES[$i]}" >>"$tmp"; done
  mv "$tmp" "$FILE"
  trap - EXIT

  if [ "$FILE_EXISTS" = 1 ]; then
    say "added to $FILE (existing values untouched): ${ADD_KEYS[*]:-} ${FILL_KEYS[*]:-}"
  else
    say "wrote $FILE (mode 600, $mode install, ${#ADD_KEYS[@]} keys; values are not shown)"
  fi
}

# Sourced (deploy/install.sh reads key_line_re from here), the file only defines functions; run, it generates.
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
