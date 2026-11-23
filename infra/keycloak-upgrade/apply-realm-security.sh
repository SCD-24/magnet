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
# Compose (from the repo root):
#   docker compose exec -T keycloak sh -s < infra/keycloak-upgrade/apply-realm-security.sh
# Helm (admin credentials come from the magnet-keycloak-admin secret, already in the pod env):
#   kubectl -n <ns> exec -i <keycloak-pod> -- env KC_URL=http://localhost:8080/auth sh -s \
#     < infra/keycloak-upgrade/apply-realm-security.sh
#
# Environment: KC_URL (default http://localhost:8080), KC_REALM (default magnet),
# KC_ADMIN_USER / KC_ADMIN_PASSWORD (default KC_BOOTSTRAP_ADMIN_USERNAME / _PASSWORD, then the
# legacy KEYCLOAK_ADMIN / KEYCLOAK_ADMIN_PASSWORD that the Helm secret provides).
set -eu

KCADM="${KCADM:-/opt/keycloak/bin/kcadm.sh}"
URL="${KC_URL:-http://localhost:8080}"
REALM="${KC_REALM:-magnet}"
USER_NAME="${KC_ADMIN_USER:-${KC_BOOTSTRAP_ADMIN_USERNAME:-${KEYCLOAK_ADMIN:-}}}"
USER_PASS="${KC_ADMIN_PASSWORD:-${KC_BOOTSTRAP_ADMIN_PASSWORD:-${KEYCLOAK_ADMIN_PASSWORD:-}}}"
if [ -z "$USER_NAME" ] || [ -z "$USER_PASS" ]; then
  echo "set KC_ADMIN_USER and KC_ADMIN_PASSWORD (no KC_BOOTSTRAP_ADMIN_* or KEYCLOAK_ADMIN* in this environment)" >&2
  exit 2
fi

# mktemp creates the file 0600; kcadm stores its access and refresh tokens in it.
CONFIG="$(mktemp)"
trap 'rm -f "$CONFIG"' EXIT
# POSIX sh (dash) does not run the EXIT trap on a fatal signal; turn the signals into an exit so the token file goes.
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# The password goes in through KC_CLI_PASSWORD (kcadm reads it when --user is set and no password option is given),
# not as a command-line argument: an argument is world-readable in /proc/<pid>/cmdline and `ps`, an environment
# variable is only readable by the same user and root. It is set for this one command only.
KC_CLI_PASSWORD="$USER_PASS" "$KCADM" config credentials --config "$CONFIG" --server "$URL" --realm master \
  --user "$USER_NAME"

"$KCADM" update "realms/$REALM" --config "$CONFIG" \
  -s bruteForceProtected=true \
  -s permanentLockout=false \
  -s failureFactor=5 \
  -s waitIncrementSeconds=60 \
  -s quickLoginCheckMilliSeconds=1000 \
  -s minimumQuickLoginWaitSeconds=60 \
  -s maxFailureWaitSeconds=900 \
  -s maxDeltaTimeSeconds=43200 \
  -s 'passwordPolicy=length(12) and notUsername and notEmail'

echo "applied; current values:"
"$KCADM" get "realms/$REALM" --config "$CONFIG" \
  --fields bruteForceProtected,permanentLockout,failureFactor,maxFailureWaitSeconds,passwordPolicy
