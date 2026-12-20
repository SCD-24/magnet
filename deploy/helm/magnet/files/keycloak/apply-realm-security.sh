#!/bin/sh
set -eu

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

CONFIG="$(mktemp)"
trap 'rm -f "$CONFIG"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
TRUSTSTORE=""
if [ -n "${KC_CA_FILE:-}" ]; then
  if [ ! -r "$KC_CA_FILE" ]; then
    echo "KC_CA_FILE '$KC_CA_FILE' is not a readable file" >&2
    exit 2
  fi
  TRUSTSTORE="$CONFIG.truststore.p12"
  trap 'rm -f "$CONFIG" "$TRUSTSTORE"' EXIT
  KC_CLI_TRUSTSTORE_PASSWORD="kc-ca-trust"
  export KC_CLI_TRUSTSTORE_PASSWORD
  if ! "$KEYTOOL" -importcert -noprompt -alias keycloak-ca -file "$KC_CA_FILE" -keystore "$TRUSTSTORE" \
    -storetype PKCS12 -storepass "$KC_CLI_TRUSTSTORE_PASSWORD" >/dev/null; then
    echo "could not import KC_CA_FILE '$KC_CA_FILE' into a truststore (not a PEM certificate?)" >&2
    exit 2
  fi
fi

kc() {
  "$KCADM" "$@" --config "$CONFIG" ${TRUSTSTORE:+--truststore "$TRUSTSTORE"}
}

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

current_value() {
  printf '%s\n' "$CURRENT" |
    sed -n 's/^[[:space:]]*"'"$1"'"[[:space:]]*:[[:space:]]*//p' |
    sed 's/,[[:space:]]*$//; s/^"//; s/"$//' |
    head -n 1
}

term_arg() {
  case "$1" in
    *"("*) _a="${1#*\(}" && printf '%s' "${_a%\)}" ;;
  esac
}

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

weakens() {
  [ -n "$3" ] || return 1
  case "$1" in
    bruteForceProtected | permanentLockout) [ "$3" = true ] && [ "$2" != true ] ;;
    passwordPolicy) policy_weaker "$2" "$3" ;;
    failureFactor) [ "$4" = true ] && is_number "$3" && is_number "$2" && [ "$3" -lt "$2" ] ;;
    waitIncrementSeconds | quickLoginCheckMilliSeconds | minimumQuickLoginWaitSeconds | \
      maxFailureWaitSeconds | maxDeltaTimeSeconds)
      [ "$4" = true ] && is_number "$3" && is_number "$2" && [ "$3" -gt "$2" ]
      ;;
    *) return 1 ;;
  esac
}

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
    RAW="$(kc get clients -r "$APP_REALM" -q clientId=magnet-web \
      --fields redirectUris,webOrigins,attributes)"
    FLAT="$(printf '%s\n' "$RAW" |
      sed -n 'H;${x;s/\n/ /g;:a;s/^\(\("\([^"\\]\|\\.\)*"\|[^"[:space:]]\)*\)[[:space:]]/\1/;ta;p;}')"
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

FIELDS=""
for arg in "$@"; do
  [ "$arg" = "-s" ] && continue
  FIELDS="${FIELDS:+$FIELDS,}${arg%%=*}"
done
WEAKER=""
SEEN=""
for REALM in $REALMS; do
  case " $SEEN " in *" $REALM "*) continue ;; esac
  SEEN="${SEEN:+$SEEN }$REALM"
  CURRENT="$(kc get "realms/$REALM" --fields "$FIELDS")"
  LOCKOUT_ON="$(current_value bruteForceProtected)"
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
