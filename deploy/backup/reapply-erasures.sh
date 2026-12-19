#!/usr/bin/env bash
# Re-apply completed account erasures to ONE store of a restored install (#179, D4). First store: Keycloak.
#
#   deploy/backup/reapply-erasures.sh --store keycloak            # dry run: counts only, deletes nothing
#   deploy/backup/reapply-erasures.sh --store keycloak --apply    # deletes the matching Keycloak users
#
# restore.sh writes deploy/rendered/erasure-pending when the host's erasure ledger lists erasures made after the
# backup. Each line is `YYYYMMDDTHHMMSSZ <sha256 of the erased subject> [request id]`. For Keycloak the subject is the
# Keycloak user id (a UUID; docs/architecture/account-erasure-keycloak.md, K2), so no database is needed to find the
# user: this script lists the realm's user ids, hashes each one (sha256 of the id text, no newline, lower-case hex)
# and deletes the users whose hash is in the marker. It never takes an id from the marker, an argument or the network.
#
# Run it after restore.sh and `deploy/install.sh --render-realm`, with only the data stores started (keycloak must
# run; the other services stay stopped, see deploy/backup/README.md, "Erasures and restore"). kcadm runs INSIDE the
# keycloak container with that container's own admin credentials (as install.sh --create-user does): the password
# reaches kcadm through KC_CLI_PASSWORD, never an argument, and nothing here prints a user id, a username or an address.
#
# After --apply it lists the realm again and fails unless no user hashes to an entry of the marker. Only then it
# appends `<hash> keycloak <UTC stamp>` for every entry to deploy/rendered/erasure-reapplied (mode 600, not in any
# backup). That file is a progress note for the operator: this script never reads it to skip work, and restore.sh
# deletes it when it writes a new marker. THIS SCRIPT NEVER DELETES THE MARKER. The proxy stays held back, and the
# other stores (Postgres, Vault, MinIO, computer-runtime-state) still have to be re-erased before the marker goes.
#
# Environment: KC_REALM (default magnet). Exit: 0 done (or dry run), 1 refused or failed (nothing recorded), 2 usage.
set -euo pipefail
umask 077

die() { echo "reapply-erasures: $*" >&2; exit 1; }
usage() { echo "usage: reapply-erasures.sh --store keycloak [--apply]" >&2; exit 2; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
store=
apply=0
while [ $# -gt 0 ]; do
  case "$1" in
    --store) [ $# -ge 2 ] || usage; store=$2; shift 2 ;;
    --apply) apply=1; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
    *) usage ;;
  esac
done
[ "$store" = keycloak ] || { echo "reapply-erasures: only --store keycloak is built; Postgres, Vault, MinIO and computer-runtime-state are still re-erased by hand (deploy/backup/README.md)." >&2; usage; }
realm=${KC_REALM:-magnet}
# The realm name goes into a URL path: plain realm-name characters only, never '.' or '..'.
[[ "$realm" =~ ^[A-Za-z0-9._-]{1,64}$ ]] && [ "$realm" != . ] && [ "$realm" != .. ] || die "KC_REALM '$realm' is not a plain realm name"

pending=$root/deploy/rendered/erasure-pending
reapplied=$root/deploy/rendered/erasure-reapplied
[ ! -L "$pending" ] && [ -f "$pending" ] || die "$pending does not exist (or is not a regular file): restore.sh found no completed erasure to re-apply"
[ -r "$pending" ] || die "cannot read $pending"
# Same owner and mode rule as the ledger in restore.sh: a marker another local user could edit could hide an entry.
lstat=$(stat -c '%u %a' "$pending" 2> /dev/null || stat -f '%u %Lp' "$pending" 2> /dev/null) || die "cannot stat $pending"
lowner=${lstat%% *}
lmode=${lstat##* }
{ [ "$lowner" = 0 ] || [ "$lowner" = "$(id -u)" ]; } || die "$pending is owned by uid $lowner, not root or the user running this script"
[[ "$lmode" =~ ^[0-7]{3,4}$ ]] && [ $((8#$lmode & 8#022)) -eq 0 ] || die "$pending has mode $lmode: it must not be group- or world-writable"
entries=$(grep -Ev '^[[:space:]]*(#.*)?$' "$pending" || true)
[ -n "$entries" ] || die "$pending has no entries: nothing to re-apply"
bad=$(printf '%s\n' "$entries" | grep -Evc '^[0-9]{8}T[0-9]{6}Z [0-9a-f]{64}( [0-9A-Za-z-]{1,64})?$' || true)
[ "$bad" -eq 0 ] || die "$pending has $bad malformed line(s)"
hashes=$(printf '%s\n' "$entries" | awk '{print $2}' | sort -u)

# sha256 of the id text as 64 lower-case hex characters. Returns 1 (prints nothing) when no hash tool works or its
# answer is not a hash: an empty "hash" would match nothing and let a run look clean while the erased user is still there.
sha256_of() {
  local h
  if command -v sha256sum > /dev/null 2>&1; then h=$(printf '%s' "$1" | sha256sum 2> /dev/null | cut -d' ' -f1) || return 1
  elif command -v shasum > /dev/null 2>&1; then h=$(printf '%s' "$1" | shasum -a 256 2> /dev/null | cut -d' ' -f1) || return 1
  else return 1; fi
  [[ "$h" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$h"
}
# Known-answer check before anything else is asked of Keycloak: sha256("abc").
[ "$(sha256_of abc || true)" = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad ] || die "no working sha256 tool (sha256sum or shasum): nothing was deleted or recorded"
compose_cmd() { (cd "$root" && docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml -f deploy/compose/proxy.yml "$@"); }

# Runs inside the keycloak container as `sh -c SCRIPT sh REALM OP`. OP list: print every user id of the realm, one per
# line (pages of up to 100; the server may return fewer, so only an empty page ends the list). OP delete: read ids on stdin (one per line, UUIDs only), delete each, print nothing.
# Exit codes: 10 cannot log in, 14 unexpected answer, 21 no admin credentials, 22 bad argument, 23 a delete failed.
read -r -d '' KC_SCRIPT <<'EOS' || true
set -u
KCADM="${KCADM:-/opt/keycloak/bin/kcadm.sh}"
URL="${KC_ADMIN_URL:-http://localhost:8080}"
REALM="${1:-}"
OP="${2:-}"
[ -n "${KC_BOOTSTRAP_ADMIN_USERNAME:-}" ] && [ -n "${KC_BOOTSTRAP_ADMIN_PASSWORD:-}" ] || exit 21
case "$REALM" in '' | . | .. | *[!A-Za-z0-9._-]*) exit 22 ;; esac
CONFIG="$(mktemp)"
trap 'rm -f "$CONFIG"' EXIT
trap 'exit 143' HUP INT TERM
kc() { "$KCADM" "$@" --config "$CONFIG"; }
is_uuid() {
  case "$1" in
    ????????-????-????-????-????????????) case "$1" in *[!0-9a-f-]*) return 1 ;; *) return 0 ;; esac ;;
    *) return 1 ;;
  esac
}
(
  KC_CLI_PASSWORD="$KC_BOOTSTRAP_ADMIN_PASSWORD"
  export KC_CLI_PASSWORD
  kc config credentials --server "$URL" --realm master --user "$KC_BOOTSTRAP_ADMIN_USERNAME"
) > /dev/null 2>&1 || exit 10
case "$OP" in
  list)
    first=0
    pages=0
    while :; do
      # A server that ignores `first` would repeat page one for ever: stop after 1,000,000 users' worth of pages.
      pages=$((pages + 1))
      [ "$pages" -le 10000 ] || exit 14
      page="$(kc get users -r "$REALM" --fields id --format csv --noquotes -q "first=$first" -q max=100 2> /dev/null)" || exit 14
      n=0
      while IFS= read -r id; do
        [ -n "$id" ] || continue
        is_uuid "$id" || exit 14
        printf '%s\n' "$id"
        n=$((n + 1))
      done <<PAGE
$page
PAGE
      [ "$n" -gt 0 ] || break
      first=$((first + n))
    done
    ;;
  delete)
    rc=0
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      is_uuid "$id" || exit 22
      kc delete "users/$id" -r "$REALM" > /dev/null 2>&1 || rc=23
    done
    exit "$rc"
    ;;
  *) exit 22 ;;
esac
EOS

kc_run() { compose_cmd exec -T keycloak sh -c "$KC_SCRIPT" sh "$realm" "$@"; }
explain() {
  case "$1" in
    10) die "cannot log in to the Keycloak admin API inside the keycloak container (is keycloak up and the .env admin password the restored one?)" ;;
    14) die "Keycloak answered with something other than a list of user ids; nothing was deleted or recorded" ;;
    21) die "the keycloak container has no KC_BOOTSTRAP_ADMIN_USERNAME / _PASSWORD" ;;
    23) die "Keycloak refused to delete at least one matching user; run again, nothing was recorded" ;;
    *) die "the Keycloak step failed (exit $1)" ;;
  esac
}

[ -n "$(compose_cmd ps -q keycloak 2> /dev/null)" ] || die "the keycloak container is not running; start only the data stores first (postgres vault minio keycloak)"

# ids of the realm whose hash is in the marker, one per line (stdout), the realm's user count on fd 3 is not needed.
matching_ids() {
  local listing rc=0 id h
  # The marker's hashes as a set. No `printf | grep -q` here: under pipefail, grep -q exiting early gives printf a
  # SIGPIPE, so a match is read as "no match" once the marker is larger than the pipe buffer (infosec H1).
  local -A want=()
  while IFS= read -r h; do [ -z "$h" ] || want[$h]=1; done <<< "$hashes"
  listing=$(kc_run list) || rc=$?
  [ "$rc" -eq 0 ] || explain "$rc"
  total=0
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    [[ "$id" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || die "Keycloak listed an id that is not a UUID; nothing was deleted or recorded"
    total=$((total + 1))
    h=$(sha256_of "$id") || die "cannot hash a Keycloak user id; nothing was deleted or recorded"
    if [ -n "${want[$h]-}" ]; then printf '%s\n' "$id"; fi
  done <<< "$listing"
  echo "$total" > "$tmpcount"
}
tmpcount=$(mktemp)
trap 'rm -f "$tmpcount"' EXIT

ids=$(matching_ids)
total=$(cat "$tmpcount")
nmatch=0
[ -z "$ids" ] || nmatch=$(printf '%s\n' "$ids" | wc -l | tr -d ' ')
nentries=$(printf '%s\n' "$hashes" | wc -l | tr -d ' ')
echo "reapply-erasures: realm $realm has $total user(s); $nmatch match $nentries pending erasure entr$([ "$nentries" -eq 1 ] && echo y || echo ies)." >&2
if [ "$apply" -eq 0 ]; then
  echo "reapply-erasures: dry run, nothing deleted. Run again with --apply to delete $nmatch user(s)." >&2
  exit 0
fi

if [ -n "$ids" ]; then
  rc=0
  printf '%s\n' "$ids" | kc_run delete || rc=$?
  [ "$rc" -eq 0 ] || explain "$rc"
fi
# Read back: a user that is still listed (even one a failed delete reported as done) stops the run before anything is recorded.
left=$(matching_ids)
[ -z "$left" ] || die "$(printf '%s\n' "$left" | wc -l | tr -d ' ') matching user(s) are still in realm $realm after the delete; nothing was recorded"

stamp=$(date -u +%Y%m%dT%H%M%SZ)
touch "$reapplied"
chmod 600 "$reapplied"
while IFS= read -r h; do
  grep -Fxq -- "$h keycloak" <(awk '{print $1, $2}' "$reapplied") || printf '%s keycloak %s\n' "$h" "$stamp" >> "$reapplied"
done <<< "$hashes"
echo "reapply-erasures: Keycloak is clean for all $nentries entr$([ "$nentries" -eq 1 ] && echo y || echo ies) ($nmatch user(s) deleted); progress noted in $reapplied." >&2
echo "reapply-erasures: the marker $pending is NOT removed and the proxy stays held back. Still to re-erase by hand: Postgres, Vault, MinIO, computer-runtime-state (deploy/backup/README.md, \"Erasures and restore\")." >&2
