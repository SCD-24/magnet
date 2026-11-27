#!/bin/sh
# Upgrade step for EXISTING deployments (#787).
#
# Keycloak only reads infra/keycloak/magnet-realm.json (`--import-realm`) when the realm does not
# exist yet, and it keeps the realm in Postgres. So the brute-force lockout and the password policy
# added to the realm file reach fresh installs only. Run this once per existing deployment, inside
# the Keycloak container, to apply the same values. It is idempotent: re-running changes nothing.
#
# Keep the values below equal to the realm file (infra/keycloak.test.ts checks that).
#
# It hardens the application realm AND the master realm (#933): Keycloak creates `master` itself, so no
# import file ever carried a lockout or password policy for it, and it holds the admin accounts. The same
# values apply to both (the master admin is the account an attacker wants). The temporary lockout means a
# stranger can pause the admin login for up to maxFailureWaitSeconds by guessing wrongly; that is the
# accepted trade-off (permanentLockout stays false). It reads EVERY realm before it changes any: one stricter
# or unreadable realm stops the run with nothing changed. The password policy only applies to passwords
# set after this runs; an existing short admin password stays valid until it is changed.
#
# It never weakens a stricter realm (#823): it reads the current values first and, if applying a
# value would lower the lockout or drop/lower a password-policy rule, it changes nothing and exits 3.
# Pass --force (or KC_ALLOW_WEAKER=1 or KC_ALLOW_WEAKER=true; any other value does not force) to apply
# the values anyway. If the current realm cannot be read (kcadm output that is empty, one line, or an
# error text, so `bruteForceProtected` is neither true nor false), it changes nothing and exits 4.
#
# Docker Compose (service keycloak-realm-security) and Helm (post-install,post-upgrade hook Job) run this
# automatically through apply-realm-security-retry.sh (#823). To run it by hand:
# Compose (from the repo root):
#   docker compose exec -T keycloak sh -s < infra/keycloak-upgrade/apply-realm-security.sh
# Helm (admin credentials come from the magnet-keycloak-admin secret, already in the pod env):
#   kubectl -n <ns> exec -i <keycloak-pod> -- env KC_URL=http://localhost:8080/auth sh -s \
#     < infra/keycloak-upgrade/apply-realm-security.sh
# Add `-- --force` after `sh -s` (or `KC_ALLOW_WEAKER=1` to env/-e) to override the check.
#
# --check-signup-only (#1020, S5) changes nothing: it reads every realm and exits 5 when one has
# registrationAllowed other than false (open sign-up). The proxy overlay runs it as `signup-guard` and the
# proxy waits for it: proxy-guard checks the realm FILE, but Keycloak imports it only once, so a database
# restored from an older backup keeps whatever sign-up setting it had. Exit 4 if the value cannot be read.
#
# --check-redirects (#1020, infosec I1) is the same kind of read-only gate for the redirect settings of the
# `magnet-web` client in the application realm (KC_REALM): redirectUris must be exactly
# ["https://$MAGNET_DOMAIN/callback"], webOrigins exactly ["https://$MAGNET_DOMAIN"] and the
# post.logout.redirect.uris attribute exactly "https://$MAGNET_DOMAIN". Anything else (a localhost value from an
# older template, a wildcard, an added host) exits 5; an answer it cannot read exits 4. MAGNET_DOMAIN is
# required (exit 2 without it). It combines with --check-signup-only (both run, one exit code). Users are not checked.
# --check-redirects also reads two more things of the application realm (infosec 7211697789, G3 and G2):
#   - the client ids: any client other than Keycloak's built-ins (account, account-console, admin-cli, broker,
#     realm-management, security-admin-console) and magnet-web exits 5, unless its id is listed in
#     MAGNET_ALLOW_CLIENTS (space-separated). Only ids are compared; a built-in changed in place is not looked at.
#   - the identity providers: any with trustEmail true exits 5 (a provider that is not trusted is fine).
# An answer that is not the list it parses exits 4. MAGNET_ALLOW_CLIENTS holds plain client-id characters only (exit 2).
#
# TLS (#919, #933): with an https KC_URL, kcadm checks the server certificate against Java's default truststore.
# A certificate from a private CA (the chart's keycloakTls, the Compose dev CA) needs KC_CA_FILE: the PEM file of
# the CA (or the self-signed certificate). The script imports it into a throw-away PKCS12 truststore with keytool
# (in the Keycloak image) and hands that to every kcadm call (`--truststore`, password in KC_CLI_TRUSTSTORE_PASSWORD), so the admin
# password is never sent to a server that cannot prove its name under that CA. A missing or unusable KC_CA_FILE
# exits 2 (final, not retried). There is no switch to skip verification.
#
# Environment: KC_URL (default http://localhost:8080), KC_CA_FILE (PEM CA for an https KC_URL, optional), KC_REALMS (space-separated realm names; default
# "$KC_REALM master"), KC_REALM (the application realm, default magnet; ignored when KC_REALMS is set),
# KC_ADMIN_USER / KC_ADMIN_PASSWORD (default KC_BOOTSTRAP_ADMIN_USERNAME / _PASSWORD, then the
# legacy KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD that the Helm secret provides).
set -eu

# Only 1 or true force; KC_ALLOW_WEAKER=0, false, no or anything else leaves the check on.
FORCE=""
CHECK_SIGNUP_ONLY=""
CHECK_REDIRECTS=""
case "${KC_ALLOW_WEAKER:-}" in
  1 | true) FORCE=1 ;;
esac
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --check-signup-only) CHECK_SIGNUP_ONLY=1 ;;
    --check-redirects) CHECK_REDIRECTS=1 ;;
    *)
      echo "usage: apply-realm-security.sh [--force | --check-signup-only] [--check-redirects]" >&2
      exit 2
      ;;
  esac
done

KCADM="${KCADM:-/opt/keycloak/bin/kcadm.sh}"
KEYTOOL="${KEYTOOL:-keytool}"
URL="${KC_URL:-http://localhost:8080}"
REALMS="${KC_REALMS:-${KC_REALM:-magnet} master}"
# The names go into a URL path (realms/<name>): allow only plain realm-name characters.
# set -f: the list is split by the shell below, so a '*' or '?' must stay a (rejected) name and not expand
# to the file names of the working directory.
set -f
_n=0
for _r in $REALMS; do
  case "$_r" in
    '' | *[!A-Za-z0-9._-]* | . | ..)
      echo "invalid realm name in KC_REALMS/KC_REALM: '$_r'" >&2
      exit 2
      ;;
  esac
  _n=$((_n + 1))
done
if [ "$_n" -eq 0 ]; then
  echo "KC_REALMS names no realm" >&2
  exit 2
fi
USER_NAME="${KC_ADMIN_USER:-${KC_BOOTSTRAP_ADMIN_USERNAME:-${KEYCLOAK_ADMIN:-}}}"
USER_PASS="${KC_ADMIN_PASSWORD:-${KC_BOOTSTRAP_ADMIN_PASSWORD:-${KEYCLOAK_ADMIN_PASSWORD:-}}}"
if [ -z "$USER_NAME" ] || [ -z "$USER_PASS" ]; then
  echo "set KC_ADMIN_USER and KC_ADMIN_PASSWORD (no KC_BOOTSTRAP_ADMIN_* or KEYCLOAK_ADMIN* in this environment)" >&2
  exit 2
fi

# The values to apply. This is the single source: the weaker-than check and the update both read it.
set -- \
  -s bruteForceProtected=true \
  -s permanentLockout=false \
  -s failureFactor=5 \
  -s waitIncrementSeconds=60 \
  -s quickLoginCheckMilliSeconds=1000 \
  -s minimumQuickLoginWaitSeconds=60 \
  -s maxFailureWaitSeconds=900 \
  -s maxDeltaTimeSeconds=43200 \
  -s 'passwordPolicy=length(12) and notUsername and notEmail'

# mktemp creates the file 0600; kcadm stores its access and refresh tokens in it.
CONFIG="$(mktemp)"
trap 'rm -f "$CONFIG"' EXIT
# POSIX sh (dash) does not run the EXIT trap on a fatal signal; turn the signals into an exit so the token file goes.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# The CA goes into a PKCS12 truststore next to the config file (removed with it). kcadm does NOT keep --truststore in
# its config file after `config credentials`, so every kcadm call below passes --truststore itself (without it a later
# call would fall back to the JVM default cacerts and fail the TLS handshake). A truststore holds public
# certificates only: its password protects integrity, not a secret, and kcadm needs one to open it.
TRUSTSTORE=""
if [ -n "${KC_CA_FILE:-}" ]; then
  if [ ! -r "$KC_CA_FILE" ]; then
    echo "KC_CA_FILE '$KC_CA_FILE' is not a readable file" >&2
    exit 2
  fi
  TRUSTSTORE="$CONFIG.truststore.p12"
  trap 'rm -f "$CONFIG" "$TRUSTSTORE"' EXIT
  # The password is never an argument: every kcadm call reads it from KC_CLI_TRUSTSTORE_PASSWORD (else it would
  # prompt on the console), so export it for the whole run.
  KC_CLI_TRUSTSTORE_PASSWORD="kc-ca-trust"
  export KC_CLI_TRUSTSTORE_PASSWORD
  if ! "$KEYTOOL" -importcert -noprompt -alias keycloak-ca -file "$KC_CA_FILE" -keystore "$TRUSTSTORE" \
    -storetype PKCS12 -storepass "$KC_CLI_TRUSTSTORE_PASSWORD" >/dev/null; then
    echo "could not import KC_CA_FILE '$KC_CA_FILE' into a truststore (not a PEM certificate?)" >&2
    exit 2
  fi
fi

# The one way this script runs kcadm: every call, in every mode, gets the token file and the truststore (kcadm keeps
# no truststore between calls, and the gates below run over https too). Do not call "$KCADM" directly.
kc() {
  "$KCADM" "$@" --config "$CONFIG" ${TRUSTSTORE:+--truststore "$TRUSTSTORE"}
}

# The password goes in through KC_CLI_PASSWORD (kcadm reads it when --user is set and no password option is given),
# not as a command-line argument: an argument is world-readable in /proc/<pid>/cmdline and `ps`, an environment
# variable is only readable by the same user and root. It is set for this one command only.
# The subshell keeps KC_CLI_PASSWORD out of every later kcadm call (a variable set before a shell function call may stay set).
(
  KC_CLI_PASSWORD="$USER_PASS"
  export KC_CLI_PASSWORD
  kc config credentials --server "$URL" --realm master --user "$USER_NAME"
)

is_number() {
  case "$1" in
    '' | *[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

# Value of one top-level field in the (pretty-printed) JSON that `kcadm get` prints; empty if absent.
current_value() {
  printf '%s\n' "$CURRENT" |
    sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*//p' |
    sed 's/,[[:space:]]*$//; s/^"//; s/"$//' |
    head -n 1
}

# Argument of a password-policy term: "length(12)" -> "12", "notUsername" -> "".
term_arg() {
  case "$1" in
    *"("*) _a="${1#*\(}" && printf '%s' "${_a%\)}" ;;
  esac
}

# Is the new policy $1 weaker than the existing policy $2: does it drop a rule, or lower/change its argument?
policy_weaker() {
  _old="$2 and "
  while [ -n "$_old" ]; do
    _term="${_old%% and *}"
    _old="${_old#* and }"
    [ -n "$_term" ] || continue
    _name="${_term%%(*}"
    _found=0
    _new="$1 and "
    while [ -n "$_new" ]; do
      _nterm="${_new%% and *}"
      _new="${_new#* and }"
      [ "${_nterm%%(*}" = "$_name" ] || continue
      _found=1
      _oa="$(term_arg "$_term")"
      _na="$(term_arg "$_nterm")"
      if is_number "$_oa" && is_number "$_na"; then
        case "$_name" in
          # A smaller number is the stricter setting for these.
          maxLength | forceExpiredPasswordChange) [ "$_na" -le "$_oa" ] || return 0 ;;
          *) [ "$_na" -ge "$_oa" ] || return 0 ;;
        esac
      else
        [ "$_na" = "$_oa" ] || return 0
      fi
      break
    done
    [ "$_found" = 1 ] || return 0
  done
  return 1
}

# Would setting $1 to $2 weaken the realm, whose value for it is $3 (and the lockout is on if $4 = true)?
# A missing realm value never counts: there is nothing stricter to keep.
weakens() {
  [ -n "$3" ] || return 1
  case "$1" in
    bruteForceProtected | permanentLockout) [ "$3" = true ] && [ "$2" != true ] ;;
    passwordPolicy) policy_weaker "$2" "$3" ;;
    # The timing values are not in effect while the lockout is off, so they cannot be lowered then.
    failureFactor) [ "$4" = true ] && is_number "$3" && is_number "$2" && [ "$3" -lt "$2" ] ;;
    waitIncrementSeconds | quickLoginCheckMilliSeconds | minimumQuickLoginWaitSeconds | \
      maxFailureWaitSeconds | maxDeltaTimeSeconds)
      [ "$4" = true ] && is_number "$3" && is_number "$2" && [ "$3" -gt "$2" ]
      ;;
    *) return 1 ;;
  esac
}

# How many times the fixed string $2 occurs in $1 (shell only).
count_of() {
  _rest="$1"
  _c=0
  while :; do
    case "$_rest" in
      *"$2"*) _c=$((_c + 1)); _rest="${_rest#*"$2"}" ;;
      *) break ;;
    esac
  done
  echo "$_c"
}

# Read-only gates on the LIVE realms (--check-signup-only, --check-redirects). Anything but the expected value
# counts as a failure (fail closed); an unreadable answer is exit 4, like the lockout read below.
if [ -n "$CHECK_SIGNUP_ONLY" ] || [ -n "$CHECK_REDIRECTS" ]; then
  BAD=0
  if [ -n "$CHECK_SIGNUP_ONLY" ]; then
    OPEN=""
    SEEN=""
    for REALM in $REALMS; do
      case " $SEEN " in *" $REALM "*) continue ;; esac
      SEEN="${SEEN:+$SEEN }$REALM"
      CURRENT="$(kc get "realms/$REALM" --fields registrationAllowed)"
      case "$(current_value registrationAllowed)" in
        false) ;;
        true) OPEN="${OPEN:+$OPEN }$REALM" ;;
        *)
          echo "cannot read registrationAllowed of realm \"$REALM\"; nothing changed" >&2
          exit 4
          ;;
      esac
    done
    if [ -n "$OPEN" ]; then
      echo "sign-up is open in realm(s) \"$OPEN\" (registrationAllowed is true). This happens when the database comes from an older backup or install: Keycloak imports the realm file only once. Close it (admin console through an SSH tunnel, Realm settings > Login > User registration off), then run the start command again. Nothing was changed." >&2
      BAD=1
    else
      echo "sign-up is closed in realm(s) \"$SEEN\""
    fi
  fi
  if [ -n "$CHECK_REDIRECTS" ]; then
    DOMAIN="${MAGNET_DOMAIN:-}"
    # The domain is compared as text and printed: only plain DNS-name characters (install.sh validates the same).
    case "$DOMAIN" in
      '' | *[!a-z0-9.-]*)
        echo "--check-redirects needs MAGNET_DOMAIN (a lowercase DNS name)" >&2
        exit 2
        ;;
    esac
    APP_REALM="${KC_REALM:-magnet}"
    case "$APP_REALM" in
      '' | *[!A-Za-z0-9._-]* | . | ..)
        echo "invalid realm name in KC_REALM: '$APP_REALM'" >&2
        exit 2
        ;;
    esac
    # One line with the blanks OUTSIDE quotes removed, so the exact text is compared whatever the layout of
    # kcadm's JSON is, while a blank inside a value stays (and then fails the comparison). Only sed and shell
    # builtins: the Keycloak image is minimal (no grep, wc or tr is assumed).
    # kcadm runs on its own (not as the head of a pipe) so that its exit 1 ("not ready / not logged in")
    # stops the script under `set -e` and the retry wrapper retries it, instead of becoming a final exit 4.
    RAW="$(kc get clients -r "$APP_REALM" -q clientId=magnet-web \
      --fields redirectUris,webOrigins,attributes)"
    FLAT="$(printf '%s\n' "$RAW" |
      sed -n 'H;${x;s/\n/ /g;:a;s/^\(\("\([^"\\]\|\\.\)*"\|[^"[:space:]]\)*\)[[:space:]]/\1/;ta;p;}')"
    # Each key exactly once (a missing client prints nothing or `[]`; a second client would repeat a key).
    for _k in redirectUris webOrigins; do
      if [ "$(count_of "$FLAT" "\"$_k\":")" -ne 1 ]; then
        echo "cannot read $_k of client magnet-web in realm \"$APP_REALM\" (not exactly one value); nothing changed" >&2
        exit 4
      fi
    done
    _redirects="$(printf '%s' "$FLAT" | sed -n 's/.*"redirectUris":\(\[[^]]*\]\).*/\1/p')"
    _origins="$(printf '%s' "$FLAT" | sed -n 's/.*"webOrigins":\(\[[^]]*\]\).*/\1/p')"
    _logout="$(printf '%s' "$FLAT" | sed -n 's/.*"post\.logout\.redirect\.uris":"\([^"]*\)".*/\1/p')"
    if [ "$(count_of "$FLAT" 'post.logout.redirect.uris')" -gt 1 ]; then
      _logout="(more than one)"
    fi
    WRONG=""
    [ "$_redirects" = "[\"https://$DOMAIN/callback\"]" ] || WRONG="$WRONG
  redirectUris: have '$_redirects', want '[\"https://$DOMAIN/callback\"]'"
    [ "$_origins" = "[\"https://$DOMAIN\"]" ] || WRONG="$WRONG
  webOrigins: have '$_origins', want '[\"https://$DOMAIN\"]'"
    [ "$_logout" = "https://$DOMAIN" ] || WRONG="$WRONG
  post.logout.redirect.uris: have '$_logout', want 'https://$DOMAIN'"
    if [ -n "$WRONG" ]; then
      echo "client magnet-web of realm \"$APP_REALM\" does not have the redirect settings of https://$DOMAIN:$WRONG
This happens when the database comes from an older backup or install (an older template names localhost) or someone edited the client: Keycloak imports the realm file only once. Fix them in the admin console through an SSH tunnel (Clients > magnet-web), then run the start command again. Nothing was changed." >&2
      BAD=1
    else
      echo "redirect settings of client magnet-web in realm \"$APP_REALM\" are exactly those of https://$DOMAIN"
    fi

    # G3 (#1020, infosec 7211697789): no client in the application realm besides Keycloak's built-ins, magnet-web and
    # the ones the operator names in MAGNET_ALLOW_CLIENTS (space-separated client ids). Any other client with a
    # standard flow and a wide redirect would give the same account takeover as a wide magnet-web redirect, through
    # another client_id. Only the ids are compared: a built-in changed in place is not looked at.
    ALLOWED_CLIENTS="account account-console admin-cli broker magnet-web realm-management security-admin-console"
    for _c in ${MAGNET_ALLOW_CLIENTS:-}; do
      case "$_c" in
        '' | *[!A-Za-z0-9._-]*)
          echo "invalid client id in MAGNET_ALLOW_CLIENTS: '$_c'" >&2
          exit 2
          ;;
      esac
      ALLOWED_CLIENTS="$ALLOWED_CLIENTS $_c"
    done
    # max=1000: Keycloak lists 100 clients by default, and a client past the first 100 must not hide.
    RAW="$(kc get clients -r "$APP_REALM" -q max=1000 --fields clientId)"
    FLAT="$(printf '%s\n' "$RAW" |
      sed -n 'H;${x;s/\n/ /g;:a;s/^\(\("\([^"\\]\|\\.\)*"\|[^"[:space:]]\)*\)[[:space:]]/\1/;ta;p;}')"
    case "$FLAT" in
      '['*']') ;;
      *)
        echo "cannot read the client list of realm \"$APP_REALM\"; nothing changed" >&2
        exit 4
        ;;
    esac
    _rest="$FLAT"
    _seen=0
    EXTRA=""
    while :; do
      case "$_rest" in
        *'"clientId":"'*) ;;
        *) break ;;
      esac
      _rest="${_rest#*'"clientId":"'}"
      _id="${_rest%%\"*}"
      _seen=$((_seen + 1))
      # An id with a character outside the plain set (a space, so "admin-cli broker" would match two allowed ids) is
      # always an extra client; it can never be listed in MAGNET_ALLOW_CLIENTS, which takes plain characters only.
      case "$_id" in
        '' | *[!A-Za-z0-9._-]*) EXTRA="${EXTRA:+$EXTRA, }'$_id'" ;;
        *)
          case " $ALLOWED_CLIENTS " in
            *" $_id "*) ;;
            *) EXTRA="${EXTRA:+$EXTRA, }'$_id'" ;;
          esac
          ;;
      esac
    done
    # Every client must have shown up as one `"clientId":"..."` pair (else the list is not the shape parsed here).
    if [ "$_seen" -eq 0 ] || [ "$_seen" -ne "$(count_of "$FLAT" '"clientId":')" ]; then
      echo "cannot read the client list of realm \"$APP_REALM\"; nothing changed" >&2
      exit 4
    fi
    if [ -n "$EXTRA" ]; then
      echo "realm \"$APP_REALM\" has client(s) other than Keycloak's built-ins and magnet-web: $EXTRA. A client with a wide redirect URI lets an attacker take over a signed-in user's account. This happens when the database comes from a backup or install whose realm someone edited. Delete the client in the admin console through an SSH tunnel (Clients), or, if it is yours and its redirect URIs are exact, list its id in MAGNET_ALLOW_CLIENTS (space-separated), then run the start command again. Nothing was changed." >&2
      BAD=1
    else
      echo "realm \"$APP_REALM\" has no client besides Keycloak's built-ins and magnet-web (and MAGNET_ALLOW_CLIENTS)"
    fi

    # G2 (#1020, infosec 7211697789): no identity provider of the application realm may trust the email it gets.
    # With trustEmail true a user who controls the email claim at that provider is signed in with a VERIFIED email,
    # and a verified email in MAGNET_ADMIN_EMAILS makes the account an admin. The realm file has no provider; one
    # only appears in a realm someone edited.
    # max=1000 like the client list: a provider past the first page must not hide.
    RAW="$(kc get identity-provider/instances -r "$APP_REALM" -q max=1000 --fields alias,trustEmail)"
    FLAT="$(printf '%s\n' "$RAW" |
      sed -n 'H;${x;s/\n/ /g;:a;s/^\(\("\([^"\\]\|\\.\)*"\|[^"[:space:]]\)*\)[[:space:]]/\1/;ta;p;}')"
    case "$FLAT" in
      '['*']') ;;
      *)
        echo "cannot read the identity providers of realm \"$APP_REALM\"; nothing changed" >&2
        exit 4
        ;;
    esac
    _n_alias="$(count_of "$FLAT" '"alias":')"
    _n_true="$(count_of "$FLAT" '"trustEmail":true')"
    _n_false="$(count_of "$FLAT" '"trustEmail":false')"
    # Every provider must carry exactly one readable trustEmail value; anything else is unreadable, not fine.
    if [ "$_n_alias" -ne "$((_n_true + _n_false))" ]; then
      echo "cannot read trustEmail of every identity provider of realm \"$APP_REALM\"; nothing changed" >&2
      exit 4
    fi
    if [ "$_n_true" -gt 0 ]; then
      echo "realm \"$APP_REALM\" has $_n_true identity provider(s) with trustEmail true. Anyone who controls the email claim at such a provider is signed in with a verified email, which makes an account listed in MAGNET_ADMIN_EMAILS an admin. This happens when the database comes from a backup or install whose realm someone edited. Turn Trust email off or delete the provider in the admin console through an SSH tunnel (Identity providers), then run the start command again. Nothing was changed." >&2
      BAD=1
    else
      echo "realm \"$APP_REALM\" has no identity provider with trustEmail true ($_n_alias provider(s))"
    fi
  fi
  exit "$((BAD * 5))"
fi

# Read the current values before changing anything.
FIELDS=""
for arg in "$@"; do
  [ "$arg" = "-s" ] && continue
  FIELDS="${FIELDS:+$FIELDS,}${arg%%=*}"
done
# Every realm is read and checked before any is changed, so a refusal (exit 3) or an unreadable realm
# (exit 4) in one realm leaves all of them as they were. A realm that does not exist yet makes kcadm exit 1
# (the retry wrapper waits for it).
WEAKER=""
SEEN=""
for REALM in $REALMS; do
  case " $SEEN " in *" $REALM "*) continue ;; esac
  SEEN="${SEEN:+$SEEN }$REALM"
  CURRENT="$(kc get "realms/$REALM" --fields "$FIELDS")"
  LOCKOUT_ON="$(current_value bruteForceProtected)"
  # Fail closed: if the output is not the pretty JSON we parse (empty, one line, 'HTTP 403 Forbidden', ...),
  # we cannot tell whether the realm is stricter, so do not overwrite it.
  case "$LOCKOUT_ON" in
    true | false) ;;
    *)
      echo "cannot read the current values of realm \"$REALM\" (bruteForceProtected is not true or false); nothing changed" >&2
      exit 4
      ;;
  esac
  for arg in "$@"; do
    [ "$arg" = "-s" ] && continue
    key="${arg%%=*}"
    want="${arg#*=}"
    have="$(current_value "$key")"
    if weakens "$key" "$want" "$have" "$LOCKOUT_ON"; then
      WEAKER="${WEAKER}  realm $REALM, $key: realm has '$have', this script sets '$want'
"
    fi
  done
done

if [ -n "$WEAKER" ]; then
  if [ -z "$FORCE" ]; then
    printf 'refusing to weaken the realm(s) "%s"; nothing changed:\n%s' "$SEEN" "$WEAKER" >&2
    echo "re-run with --force (or KC_ALLOW_WEAKER=1) to apply these values anyway" >&2
    exit 3
  fi
  printf 'WARNING: weakening the realm(s) "%s" (forced):\n%s' "$SEEN" "$WEAKER" >&2
fi

for REALM in $SEEN; do
  kc update "realms/$REALM" "$@"
  echo "applied to realm \"$REALM\"; current values:"
  kc get "realms/$REALM" \
    --fields bruteForceProtected,permanentLockout,failureFactor,maxFailureWaitSeconds,passwordPolicy
done
