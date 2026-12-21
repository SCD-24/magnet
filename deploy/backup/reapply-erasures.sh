#!/usr/bin/env bash
# Re-apply completed account erasures to ONE store of a restored install (#179, D4). Stores: keycloak (deletes), uids
# (resolves, deletes nothing), postgres (re-opens the erasure request, deletes nothing).
#
#   deploy/backup/reapply-erasures.sh --store keycloak            # dry run: counts only, deletes nothing
#   deploy/backup/reapply-erasures.sh --store keycloak --apply    # deletes the matching Keycloak users
#   deploy/backup/reapply-erasures.sh --store uids                # dry run: counts the registry users that match
#   deploy/backup/reapply-erasures.sh --store uids --apply        # writes deploy/rendered/erasure-uids (mode 600)
#   deploy/backup/reapply-erasures.sh --store postgres            # dry run: counts only, writes nothing
#   deploy/backup/reapply-erasures.sh --store postgres --apply    # re-opens each listed user's erasure (blocks the account)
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
# other stores (Postgres, Vault, MinIO, computer-runtime-state) must have their own note before the marker goes.
#
# --store uids is the step every other store waits for (Postgres, Vault, MinIO, computer-runtime-state all key their
# data by the Magnet user id, which a hash cannot give back). With only postgres running it reads the restored
# registry."user" in a READ-ONLY session (PGOPTIONS default_transaction_read_only=on), hashes each oidc_subject (sha256 of
# the text, as for Keycloak) and writes `<hash> <user id>` for every user whose hash is in the marker to
# deploy/rendered/erasure-uids (mode 600, replaced as a whole, not in any backup; `#` lines are comments, an empty list
# still gets its header so "resolved, none" differs from "not run"). It DELETES NOTHING and writes no progress note: no
# store is re-erased by it. Delete erasure-uids together with the marker. A subject that exists under two issuers
# resolves to both users (an entry has no issuer). It prints counts only, never an id or a hash.
#
# --store postgres re-opens, in the restored database, the erasure of every user in erasure-uids (run --store uids --apply
# first). It DELETES NO ROWS: the worker's row stages (#1430 slice 3) do not exist yet, and a delete list written here
# would be a second inventory. For each user it makes registry.erasure_request hold exactly one open request in state
# `running` with its grace period over (a new row, or a `pending` one moved to `running`; a `running` one is left alone).
# That is what registry.get_account_status (erasure_pending: no login, API, routine or agent action) and
# computer.erasure_running (no new VM) read, and what the worker resumes. erasure-uids is re-validated first (private file,
# `<hash> <ULID>` lines only, every hash in the marker, no empty file) and a hash that maps to more than one user id is
# refused, printing only the count (a subject under two issuers: resolve by hand and remove the extra lines). The ids reach
# psql as COPY data on stdin, never inside the SQL text. The write is ONE transaction as $POSTGRES_USER; it is then read
# back in a second session, and only then `<hash> postgres-reopened <stamp>` is appended to erasure-reapplied. A user with a
# `pending` request still in its grace period fails the whole transaction (nothing is committed): that is a clock or ledger
# problem for a person. Counts only, never an id or a hash. The marker and erasure-uids stay.
#
# Environment: KC_REALM (default magnet, keycloak only). Exit: 0 done (or dry run), 1 refused or failed (nothing recorded), 2 usage.
set -euo pipefail
umask 077

die() { echo "reapply-erasures: $*" >&2; exit 1; }
usage() { echo "usage: reapply-erasures.sh --store keycloak|uids|postgres|vault|minio|computer [--apply]" >&2; exit 2; }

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
case "$store" in
  keycloak | uids | postgres | vault | minio | computer) ;;
  *) echo "reapply-erasures: only --store keycloak, uids, postgres, vault, minio and computer are built (deploy/backup/README.md)." >&2; usage ;;
esac
realm=${KC_REALM:-magnet}
if [ "$store" = keycloak ]; then
  [[ "$realm" =~ ^[A-Za-z0-9._-]{1,64}$ ]] && [ "$realm" != . ] && [ "$realm" != .. ] || die "KC_REALM '$realm' is not a plain realm name"
fi

pending=$root/deploy/rendered/erasure-pending
reapplied=$root/deploy/rendered/erasure-reapplied
check_private_file() {
  local f=$1 hint=${2-} st fowner fmode
  [ ! -L "$f" ] && [ -f "$f" ] || die "$f does not exist (or is not a regular file)$hint"
  [ -r "$f" ] || die "cannot read $f"
  st=$(stat -c '%u %a' "$f" 2> /dev/null || stat -f '%u %Lp' "$f" 2> /dev/null) || die "cannot stat $f"
  fowner=${st%% *}
  fmode=${st##* }
  { [ "$fowner" = 0 ] || [ "$fowner" = "$(id -u)" ]; } || die "$f is owned by uid $fowner, not root or the user running this script"
  [[ "$fmode" =~ ^[0-7]{3,4}$ ]] && [ $((8#$fmode & 8#022)) -eq 0 ] || die "$f has mode $fmode: it must not be group- or world-writable"
}
check_private_file "$pending" ": restore.sh found no completed erasure to re-apply"
entries=$(grep -Ev '^[[:space:]]*(#.*)?$' "$pending" || true)
[ -n "$entries" ] || die "$pending has no entries: nothing to re-apply"
bad=$(printf '%s\n' "$entries" | grep -Evc '^[0-9]{8}T[0-9]{6}Z [0-9a-f]{64}( [0-9A-Za-z-]{1,64})?$' || true)
[ "$bad" -eq 0 ] || die "$pending has $bad malformed line(s)"
hashes=$(printf '%s\n' "$entries" | awk '{print $2}' | sort -u)

sha256_of() {
  local h
  if command -v sha256sum > /dev/null 2>&1; then h=$(printf '%s' "$1" | sha256sum 2> /dev/null | cut -d' ' -f1) || return 1
  elif command -v shasum > /dev/null 2>&1; then h=$(printf '%s' "$1" | shasum -a 256 2> /dev/null | cut -d' ' -f1) || return 1
  else return 1; fi
  [[ "$h" =~ ^[0-9a-f]{64}$ ]] || return 1
  printf '%s\n' "$h"
}
[ "$(sha256_of abc || true)" = ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad ] || die "no working sha256 tool (sha256sum or shasum): nothing was deleted or recorded"
compose_project() {
  local p=${COMPOSE_PROJECT_NAME:-} q="" d
  if [ -f "$root/.env" ]; then
    q=$({ grep -E '^[[:space:]]*(export[[:space:]]+)?COMPOSE_PROJECT_NAME[[:space:]]*[=:]' "$root/.env" || true; } | tail -n 1 | sed -E 's/^[^=:]*[=:][[:space:]]*//; s/[[:space:]]*(#.*)?$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')
  fi
  if [ -n "$p" ] && [ -n "$q" ] && [ "$p" != "$q" ]; then
    die "COMPOSE_PROJECT_NAME is '$p' in the environment but '$q' in $root/.env, and Compose would use the environment value, so this could act on the volumes of another install. Run 'unset COMPOSE_PROJECT_NAME' or make both the same. Nothing was changed."
  fi
  if [ -n "$p" ] && [ -z "$q" ]; then
    d=$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
    [ "$p" = "$d" ] || echo "reapply-erasures: warning: COMPOSE_PROJECT_NAME is '$p' in the environment and $root/.env sets none, so Compose uses '$p' and not the directory-name default '$d'. If '$p' is left over from another install, this acts on the volumes of that install: run 'unset COMPOSE_PROJECT_NAME' to use '$d'." >&2
  fi
  [ -n "$p" ] || p=$q
  [ -n "$p" ] || p=$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
  printf '%s' "$p"
}
compose_cmd() { (cd "$root" && docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml -f deploy/compose/proxy.yml "$@"); }

if [ "$store" = uids ]; then
  uidsfile=$root/deploy/rendered/erasure-uids
  PG_SQL='SELECT id, encode(sha256(convert_to(oidc_subject, '"'UTF8'"')), '"'hex'"') FROM registry."user" WHERE oidc_subject IS NOT NULL ORDER BY id;'
  PG_CMD='PGOPTIONS="-c default_transaction_read_only=on" psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet -At -F " "'
  [ -n "$(compose_cmd ps -q postgres 2> /dev/null)" ] || die "the postgres container is not running; start only the data stores first (postgres vault minio keycloak)"
  rc=0
  listing=$(printf '%s\n' "$PG_SQL" | compose_cmd exec -T postgres sh -c "$PG_CMD") || rc=$?
  [ "$rc" -eq 0 ] || die "psql in the postgres container failed (exit $rc); nothing was written"
  declare -A want=()
  while IFS= read -r h; do [ -z "$h" ] || want[$h]=1; done <<< "$hashes"
  total=0
  pairs=
  while IFS=' ' read -r id h extra; do
    [ -n "$id$h" ] || continue
    [[ "$id" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] && [[ "$h" =~ ^[0-9a-f]{64}$ ]] && [ -z "$extra" ] || die "Postgres answered with something other than 'user id, hash' rows; nothing was written"
    total=$((total + 1))
    if [ -n "${want[$h]-}" ]; then pairs+="$h $id"$'\n'; fi
  done <<< "$listing"
  nmatch=0
  nresolved=0
  if [ -n "$pairs" ]; then
    nmatch=$(printf '%s' "$pairs" | wc -l | tr -d ' ')
    nresolved=$(printf '%s' "$pairs" | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
  fi
  nentries=$(printf '%s\n' "$hashes" | wc -l | tr -d ' ')
  echo "reapply-erasures: registry has $total user(s) with an OIDC subject; $nmatch user(s) match $nresolved of $nentries pending erasure entr$([ "$nentries" -eq 1 ] && echo y || echo ies); $((nentries - nresolved)) entr$([ $((nentries - nresolved)) -eq 1 ] && echo y || echo ies) matched no user." >&2
  if [ "$apply" -eq 0 ]; then
    echo "reapply-erasures: dry run, nothing written. Run again with --apply to write $uidsfile." >&2
    exit 0
  fi
  # An empty registry is a wrong or half-done restore (infosec L1): writing "resolved, none" would let later stores skip every erasure.
  [ "$total" -gt 0 ] || die "the restored registry has no user with an OIDC subject: wrong or half-done restore? nothing written"
  # An erased user who never signed in to Magnet has no row, so fewer resolved than entries is possible: warn, do not fail.
  if [ "$nresolved" -lt "$nentries" ]; then
    echo "reapply-erasures: warning: $((nentries - nresolved)) of $nentries pending erasure entr$([ "$nentries" -eq 1 ] && echo y || echo ies) matched no registry user (a user who never signed in to Magnet has no row); written anyway." >&2
  fi
  tmp=$(mktemp "$root/deploy/rendered/.erasure-uids.XXXXXX") || die "cannot write in $root/deploy/rendered"
  trap 'rm -f "$tmp"' EXIT
  chmod 600 "$tmp"
  { printf '# resolved %s from registry."user"; one "<hash> <user id>" per user; delete together with erasure-pending\n' "$(date -u +%Y%m%dT%H%M%SZ)"; printf '%s' "$pairs"; } > "$tmp"
  mv -f "$tmp" "$uidsfile"
  echo "reapply-erasures: wrote $nmatch user id(s) to $uidsfile (mode 600). NOTHING was deleted: run --store postgres, vault, minio, computer and keycloak next (deploy/backup/README.md, \"Erasures and restore\"), and the marker $pending stays." >&2
  exit 0
fi

# --store postgres: re-open the erasure of every user in erasure-uids (nothing is deleted; see the header).
# Every SQL text below is a constant. The validated user ids (and the request ids made here) reach psql as COPY data on
# stdin after the constant SQL, never inside it; no marker value, hash, argument or environment variable is ever SQL text.
uidsfile=$root/deploy/rendered/erasure-uids
load_erasure_uids() {
  # 1. Re-validate erasure-uids before any database call (infosec N2): it is read again here, so it is checked again.
  check_private_file "$uidsfile" ": run --store uids --apply first (nothing to re-open)"
  uentries=$(grep -Ev '^[[:space:]]*(#.*)?$' "$uidsfile" || true)
  [ -n "$uentries" ] || die "$uidsfile has no entries: run --store uids --apply first; nothing to re-open"
  bad=$(printf '%s\n' "$uentries" | grep -Evc '^[0-9a-f]{64} [0-9A-HJKMNP-TV-Z]{26}$' || true)
  [ "$bad" -eq 0 ] || die "$uidsfile has $bad malformed line(s); nothing was changed"
  declare -A inmarker=()
  while IFS= read -r h; do [ -z "$h" ] || inmarker[$h]=1; done <<< "$hashes"
  stale=0
  while IFS=' ' read -r h _; do [ -n "${inmarker[$h]-}" ] || stale=$((stale + 1)); done <<< "$uentries"
  [ "$stale" -eq 0 ] || die "$stale line(s) of $uidsfile name a hash that is not in the marker: the file is stale or edited; run --store uids --apply again; nothing was changed"
  # 2. One hash must map to one user id (infosec N1). A subject under two issuers resolves to both users, and an entry
  # has no issuer, so one of them may be another person's account: fail closed, count only, no override flag.
  nmulti=$(printf '%s\n' "$uentries" | awk '{print $1}' | sort | uniq -d | wc -l | tr -d ' ')
  [ "$nmulti" -eq 0 ] || die "$nmulti hash(es) in $uidsfile map to more than one user id: one of them may be another person's account. Resolve each by hand (check the issuer of the erased subject), then remove the extra lines; nothing was changed"
  ndupuid=$(printf '%s\n' "$uentries" | awk '{print $2}' | sort | uniq -d | wc -l | tr -d ' ')
  [ "$ndupuid" -eq 0 ] || die "$ndupuid user id(s) in $uidsfile appear on more than one line; remove the extra lines; nothing was changed"
  uids=$(printf '%s\n' "$uentries" | awk '{print $2}')
  nuids=$(printf '%s\n' "$uids" | wc -l | tr -d ' ')
}
if [ "$store" = postgres ]; then
  load_erasure_uids

  # 3. Postgres must be running (and only the data stores).
  [ -n "$(compose_cmd ps -q postgres 2> /dev/null)" ] || die "the postgres container is not running; start only the data stores first (postgres vault minio keycloak)"
  # psql runs inside the container; $POSTGRES_USER is that container's superuser, so the single quotes keep it unexpanded here.
  PG_RO='PGOPTIONS="-c default_transaction_read_only=on" psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet -At -F " "'
  PG_RW='psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet -At -F " "'
  # Constant SQL. A read-only session cannot CREATE a temp table, so the transaction opens read-write only to make the
  # (transaction-local) table and is read-only before any data is loaded; PGOPTIONS keeps the session default read-only.
  SQL_RO_HEAD='BEGIN READ WRITE;
CREATE TEMP TABLE reopen_in (user_id public.ulid PRIMARY KEY) ON COMMIT DROP;
SET TRANSACTION READ ONLY;
COPY reopen_in (user_id) FROM STDIN;'
  SQL_DRY_TAIL='SELECT count(*) FILTER (WHERE u.id IS NULL),
       count(*) FILTER (WHERE u.id IS NOT NULL AND EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state = '"'running'"')),
       count(*) FILTER (WHERE u.id IS NOT NULL AND EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state = '"'pending'"')),
       count(*) FILTER (WHERE u.id IS NOT NULL AND EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state = '"'pending'"' AND e.grace_until > clock_timestamp())),
       count(*) FILTER (WHERE u.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state IN ('"'pending'"', '"'running'"')))
  FROM reopen_in i LEFT JOIN registry."user" u ON u.id = i.user_id;
ROLLBACK;'
  # Read back: of the ids that have a user row, how many have exactly one open request, and it is running with its grace over.
  SQL_READBACK_TAIL='SELECT count(*) FILTER (WHERE u.id IS NOT NULL),
       count(*) FILTER (WHERE u.id IS NOT NULL
         AND (SELECT count(*) FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state IN ('"'pending'"', '"'running'"')) = 1
         AND EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state = '"'running'"' AND e.grace_until <= now()))
  FROM reopen_in i LEFT JOIN registry."user" u ON u.id = i.user_id;
ROLLBACK;'
  SQL_APPLY_HEAD='BEGIN;
LOCK TABLE registry.erasure_request IN SHARE ROW EXCLUSIVE MODE;
CREATE TEMP TABLE reopen_in (user_id public.ulid PRIMARY KEY, req_id public.ulid NOT NULL) ON COMMIT DROP;
COPY reopen_in (user_id, req_id) FROM STDIN;'
  SQL_APPLY_TAIL='DO $reopen$
DECLARE n integer;
BEGIN
  SELECT count(*) INTO n FROM reopen_in i
    WHERE EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = i.user_id)
      AND EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state = '"'pending'"' AND e.grace_until > clock_timestamp());
  IF n > 0 THEN RAISE EXCEPTION '"'reopen_pending_in_grace=%'"', n; END IF;
END
$reopen$;
WITH upd AS (
  UPDATE registry.erasure_request e SET state = '"'running'"'
    FROM reopen_in i
   WHERE e.user_id = i.user_id AND e.state = '"'pending'"' AND e.grace_until <= clock_timestamp()
     AND EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = i.user_id)
  RETURNING 1
), ins AS (
  INSERT INTO registry.erasure_request (id, user_id, requested_at, reauth_at, grace_until, state)
  SELECT i.req_id, i.user_id, t.at, t.at, t.at + interval '"'14 days'"', '"'running'"'
    FROM reopen_in i
   CROSS JOIN LATERAL (SELECT clock_timestamp() - interval '"'14 days 1 minute'"' AS at) t
   WHERE EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = i.user_id)
     AND NOT EXISTS (SELECT 1 FROM registry.erasure_request e WHERE e.user_id = i.user_id AND e.state IN ('"'pending'"', '"'running'"'))
  RETURNING 1
)
SELECT (SELECT count(*) FROM reopen_in),
       (SELECT count(*) FROM reopen_in i WHERE NOT EXISTS (SELECT 1 FROM registry."user" u WHERE u.id = i.user_id)),
       (SELECT count(*) FROM ins),
       (SELECT count(*) FROM upd);
COMMIT;'

  # psql with the constant head SQL, the COPY data ($3, "\n"-separated lines, may hold tabs) and the constant tail SQL on stdin.
  # Its stderr is filtered: only ERROR/FATAL lines that carry no 26-character id and no 64-hex string are shown.
  psql_run() {
    local cmd=$1 head=$2 data=$3 tail=$4 errf rc=0
    errf=$(mktemp) || die "cannot create a temporary file"
    PSQL_OUT=$(printf '%s\n%s\n\\.\n%s\n' "$head" "$data" "$tail" | compose_cmd exec -T postgres sh -c "$cmd" 2> "$errf") || rc=$?
    PSQL_RC=$rc
    PSQL_ERR=$(grep -E '^(ERROR|FATAL):' "$errf" | grep -Ev '[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{64}' || true)
    rm -f "$errf"
  }

  # 4. Dry run: counts only, one read-only session.
  psql_run "$PG_RO" "$SQL_RO_HEAD" "$uids" "$SQL_DRY_TAIL"
  [ "$PSQL_RC" -eq 0 ] || die "psql in the postgres container failed (exit $PSQL_RC); nothing was written${PSQL_ERR:+ ($PSQL_ERR)}"
  [[ "$PSQL_OUT" =~ ^[0-9]+\ [0-9]+\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || die "Postgres answered with something other than five counts; nothing was written"
  read -r c_nouser c_running c_pending c_grace c_none <<< "$PSQL_OUT"
  echo "reapply-erasures: $nuids user id(s) in erasure-uids: $c_nouser have no registry row (already gone from Postgres), $c_running already have a running erasure request, $c_pending have a pending one ($c_grace of them still in the 14-day grace period), $c_none have none." >&2
  if [ "$apply" -eq 0 ]; then
    if [ "$c_grace" -gt 0 ]; then
      echo "reapply-erasures: $c_grace pending request(s) are still in their grace period: --apply would fail and change nothing (a clock or ledger problem: a person must look at it)." >&2
    fi
    echo "reapply-erasures: dry run, nothing written. Run again with --apply to re-open the erasures (no row is deleted)." >&2
    exit 0
  fi

  # 5. --apply: ONE transaction, read-write, constant SQL, ids on stdin. A fresh request id (ULID) is made here for each user.
  b32=0123456789ABCDEFGHJKMNPQRSTVWXYZ
  new_ulid() {
    local ms hex bits d i out= v
    ms=$(date -u +%s%3N 2> /dev/null || true)
    [[ "$ms" =~ ^[0-9]{13}$ ]] || ms="$(date -u +%s)000"
    hex=$(printf '%012x' "$ms")$(od -An -N10 -tx1 /dev/urandom | tr -d ' \n')
    [[ "$hex" =~ ^[0-9a-f]{32}$ ]] || return 1
    bits=00
    for ((i = 0; i < 32; i++)); do
      d=$((16#${hex:i:1}))
      bits+=$((d >> 3 & 1))$((d >> 2 & 1))$((d >> 1 & 1))$((d & 1))
    done
    for ((i = 0; i < 130; i += 5)); do
      v=$((2#${bits:i:5}))
      out+=${b32:v:1}
    done
    [[ "$out" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || return 1
    printf '%s\n' "$out"
  }
  pairs=
  while IFS= read -r u; do
    r=$(new_ulid) || die "cannot make a request id (no /dev/urandom?); nothing was written"
    pairs+="$u"$'\t'"$r"$'\n'
  done <<< "$uids"
  pairs=${pairs%$'\n'}
  psql_run "$PG_RW" "$SQL_APPLY_HEAD" "$pairs" "$SQL_APPLY_TAIL"
  if [ "$PSQL_RC" -ne 0 ]; then
    ingrace=$(printf '%s\n' "$PSQL_ERR" | sed -n 's/.*reopen_pending_in_grace=\([0-9][0-9]*\).*/\1/p' | head -n 1)
    if [ -n "$ingrace" ]; then
      die "$ingrace pending erasure request(s) are still in their grace period: the whole transaction was rolled back and nothing was committed. That is a clock or ledger problem; a person must look at it"
    fi
    die "psql in the postgres container failed (exit $PSQL_RC); the transaction was not committed${PSQL_ERR:+ ($PSQL_ERR)}"
  fi
  [[ "$PSQL_OUT" =~ ^[0-9]+\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || die "Postgres answered with something other than four counts; check the erasure requests by hand before running again"
  read -r a_total a_nouser a_inserted a_updated <<< "$PSQL_OUT"
  a_reopened=$((a_inserted + a_updated))
  a_already=$((a_total - a_nouser - a_reopened))

  # 6. Read back in a second, read-only session: every id with a user row has exactly one open request, running, grace over.
  psql_run "$PG_RO" "$SQL_RO_HEAD" "$uids" "$SQL_READBACK_TAIL"
  [ "$PSQL_RC" -eq 0 ] || die "the read-back failed (psql exit $PSQL_RC); the re-open was committed but is not confirmed: run the dry run to see the counts${PSQL_ERR:+ ($PSQL_ERR)}"
  [[ "$PSQL_OUT" =~ ^[0-9]+\ [0-9]+$ ]] || die "the read-back answered with something other than two counts; nothing was noted"
  read -r b_users b_ok <<< "$PSQL_OUT"
  [ "$b_users" -eq "$b_ok" ] || die "read-back: $b_ok of $b_users user(s) with a registry row have exactly one running erasure request with its grace over; nothing was noted. Run the dry run to see the counts"

  # 7. Progress note: every hash of the file (all its ids are re-opened or have no row, as the read-back shows). The label is
  # postgres-reopened, not postgres: no row was deleted and the note must not suggest it.
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  touch "$reapplied"
  chmod 600 "$reapplied"
  while IFS= read -r h; do
    grep -Fxq -- "$h postgres-reopened" <(awk '{print $1, $2}' "$reapplied") || printf '%s postgres-reopened %s\n' "$h" "$stamp" >> "$reapplied"
  done <<< "$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u)"

  # 8. Final message: counts only, never an id or a hash.
  echo "reapply-erasures: $a_reopened account(s) re-opened ($a_inserted new running request(s), $a_updated pending moved to running), $a_already already had a running request, $a_nouser had no registry row." >&2
  echo "reapply-erasures: NO ROW WAS DELETED. Each re-opened account is blocked (erasure_pending: no sign-in, API or routine, no new VM, tool actions refused; a wake still starts a model run: #179 N-b); the erasure worker removes its rows once its row stages exist (#1430, slice 3). Progress noted in $reapplied as postgres-reopened." >&2
  echo "reapply-erasures: the marker $pending and $uidsfile stay and the proxy stays held back. Still to run: --store vault, minio, computer and keycloak (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 0
fi

read -r -d '' VAULT_SCRIPT <<'EOS' || true
set -u
OP="${1:-}"
KEY_FILE="${VAULT_UNSEAL_KEY_FILE:-/vault/init/unseal-key}"
MAX_STEPS=20000
MAX_LEAVES=100000
case "$OP" in list | delete) ;; *) exit 22 ;; esac
[ -s "$KEY_FILE" ] && [ -r "$KEY_FILE" ] || exit 21
root=""
tmp=""
cleanup() {
  rc=$?
  trap - EXIT
  [ -z "$tmp" ] || rm -rf "$tmp"
  if [ -n "$root" ]; then
    VAULT_TOKEN="$root" vault token revoke -self > /dev/null 2>&1 < /dev/null || { [ "$rc" -ne 0 ] || rc=24; }
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 143' HUP INT TERM
tmp=$(mktemp -d) || exit 10
cat > "$tmp/uids"
while IFS= read -r u; do
  [ -n "$u" ] || continue
  [ "${#u}" -eq 26 ] || exit 22
  case "$u" in *[!0-9A-HJKMNP-TV-Z]*) exit 22 ;; esac
done < "$tmp/uids"
vault operator generate-root -cancel > /dev/null 2>&1 < /dev/null || true
otp=$(vault operator generate-root -generate-otp 2> /dev/null < /dev/null) || exit 10
start=$(vault operator generate-root -init -otp="$otp" -format=json 2> /dev/null < /dev/null) || exit 10
nonce=$(printf '%s' "$start" | tr -d ' \t\r\n' | sed -n 's/.*"nonce":"\([^"]*\)".*/\1/p')
[ -n "$nonce" ] || exit 10
done_json=$(vault operator generate-root -nonce="$nonce" -format=json - 2> /dev/null < "$KEY_FILE") || exit 10
encoded=$(printf '%s' "$done_json" | tr -d ' \t\r\n' | sed -n 's/.*"encoded_token":"\([^"]*\)".*/\1/p')
[ -n "$encoded" ] || exit 10
root=$(printf '%s\n' "$encoded" | vault operator generate-root -decode=- -otp="$otp" 2> /dev/null) || { root=""; exit 10; }
[ -n "$root" ] || exit 10
child_json=$(VAULT_TOKEN="$root" vault token create -policy=magnet-services -no-default-policy -renewable=false -ttl=5m -format=json 2> /dev/null < /dev/null) || exit 10
child_flat=$(printf '%s' "$child_json" | tr -d ' \t\r\n')
child=$(printf '%s' "$child_flat" | sed -n 's/.*"client_token":"\([^"]*\)".*/\1/p')
accessor=$(printf '%s' "$child_flat" | sed -n 's/.*"accessor":"\([^"]*\)".*/\1/p')
child_json="" child_flat=""
[ -n "$child" ] && [ -n "$accessor" ] || exit 10
plain_name() {
  base=${1%/}
  case "$base" in '' | . | .. | *[!A-Za-z0-9._:-]*) return 1 ;; esac
  return 0
}
check_caps() {
  caps=$(VAULT_TOKEN="$root" vault token capabilities -accessor "$accessor" "secret/metadata/users/$1/" 2> /dev/null < /dev/null) || exit 15
  caps=",$(printf '%s' "$caps" | tr -d ' \t\r\n'),"
  case "$caps" in *,list,*) ;; *) exit 15 ;; esac
  case "$caps" in *,delete,*) ;; *) exit 15 ;; esac
}
walk() {
  check_caps "$1"
  : > "$tmp/leaves"
  printf 'users/%s/\n' "$1" > "$tmp/queue"
  steps=0
  while [ -s "$tmp/queue" ]; do
    cur=$(sed -n 1p "$tmp/queue")
    sed 1d "$tmp/queue" > "$tmp/queue.next"
    mv "$tmp/queue.next" "$tmp/queue"
    steps=$((steps + 1))
    [ "$steps" -le "$MAX_STEPS" ] || exit 14
    code=0
    out=$(VAULT_TOKEN="$child" vault kv list -mount=secret -format=json "$cur" 2> "$tmp/err" < /dev/null) || code=$?
    if [ "$code" -ne 0 ]; then
      [ "$code" -eq 2 ] && [ "$out" = '{}' ] && [ ! -s "$tmp/err" ] || exit 14
      continue
    fi
    printf '%s\n' "$out" | grep -o '"[^"]*"' | sed 's/^"//; s/"$//' > "$tmp/names" || true
    while IFS= read -r name; do
      plain_name "$name" || exit 14
      case "$name" in
        */) printf '%s%s\n' "$cur" "$name" >> "$tmp/queue" ;;
        *) printf '%s%s\n' "$cur" "$name" >> "$tmp/leaves" ;;
      esac
    done < "$tmp/names"
    [ "$(wc -l < "$tmp/leaves")" -le "$MAX_LEAVES" ] || exit 14
  done
}
case "$OP" in
  list)
    users=0
    keys=0
    while IFS= read -r u; do
      [ -n "$u" ] || continue
      walk "$u"
      n=$(wc -l < "$tmp/leaves" | tr -d ' ')
      [ "$n" -eq 0 ] || users=$((users + 1))
      keys=$((keys + n))
    done < "$tmp/uids"
    printf '%s %s\n' "$users" "$keys"
    ;;
  delete)
    failed=0
    while IFS= read -r u; do
      [ -n "$u" ] || continue
      walk "$u"
      while IFS= read -r leaf; do
        VAULT_TOKEN="$child" vault kv metadata delete -mount=secret "$leaf" > /dev/null 2>&1 < /dev/null || failed=1
      done < "$tmp/leaves"
    done < "$tmp/uids"
    [ "$failed" -eq 0 ] || exit 23
    ;;
esac
EOS

if [ "$store" = vault ]; then
  load_erasure_uids
  [ -n "$(compose_cmd ps -q vault 2> /dev/null)" ] || die "the vault container is not running; start only the data stores first (postgres vault minio keycloak)"
  vault_run() { printf '%s\n' "$uids" | compose_cmd exec -T vault sh -c "$VAULT_SCRIPT" sh "$@"; }
  explain_vault() {
    case "$1" in
      10) die "cannot get a short-lived token from Vault inside the vault container (sealed, or the unseal key on vault-init-data is not the restored one?); nothing was deleted or recorded" ;;
      14) die "Vault answered with something other than plain key names or an empty listing (a failed listing counts), or the listing was too large; nothing was recorded" ;;
      15) die "the short-lived Vault token cannot list and delete under users/<id>/ (is the magnet-services policy written in the restored Vault?); nothing was deleted or recorded" ;;
      21) die "the vault container has no unseal key at /vault/init/unseal-key (is vault-init-data restored?); nothing was deleted or recorded" ;;
      22) die "a user id was refused inside the vault container; nothing was deleted or recorded" ;;
      23) die "Vault refused to delete at least one key; run again, nothing was recorded" ;;
      24) die "the short-lived Vault root token could not be revoked: revoke it by hand; nothing was recorded" ;;
      *) die "the Vault step failed (exit $1); nothing was recorded" ;;
    esac
  }
  rc=0
  counts=$(vault_run list) || rc=$?
  [ "$rc" -eq 0 ] || explain_vault "$rc"
  [[ "$counts" =~ ^[0-9]+\ [0-9]+$ ]] || die "Vault answered with something other than two counts; nothing was recorded"
  read -r v_users v_keys <<< "$counts"
  echo "reapply-erasures: $nuids user id(s) in erasure-uids: $v_users have $v_keys key(s) under users/<id>/ in Vault." >&2
  if [ "$apply" -eq 0 ]; then
    echo "reapply-erasures: dry run, nothing deleted. Run again with --apply to delete those keys (every version)." >&2
    exit 0
  fi
  if [ "$v_keys" -gt 0 ]; then
    rc=0
    vault_run delete || rc=$?
    [ "$rc" -eq 0 ] || explain_vault "$rc"
  fi
  rc=0
  left=$(vault_run list) || rc=$?
  [ "$rc" -eq 0 ] || explain_vault "$rc"
  [ "$left" = "0 0" ] || die "keys of the listed users are still in Vault after the delete; nothing was recorded. Run the dry run to see the counts"
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  touch "$reapplied"
  chmod 600 "$reapplied"
  while IFS= read -r h; do
    grep -Fxq -- "$h vault" <(awk '{print $1, $2}' "$reapplied") || printf '%s vault %s\n' "$h" "$stamp" >> "$reapplied"
  done <<< "$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u)"
  echo "reapply-erasures: $v_keys key(s) of $v_users user(s) deleted from Vault (all versions); read back: none left. Progress noted in $reapplied as vault." >&2
  echo "reapply-erasures: the marker $pending and $uidsfile stay and the proxy stays held back. Postgres rows are only re-opened (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 0
fi

if [ "$store" = minio ]; then
  load_erasure_uids
  bucket=${SHARED_FILES_S3_BUCKET:-}
  if [ -z "$bucket" ] && [ -f "$root/.env" ]; then
    bucket=$(sed -n 's/^SHARED_FILES_S3_BUCKET=//p' "$root/.env" | tail -n 1 | tr -d "\"'[:space:]")
  fi
  bucket=${bucket:-magnet-shared}
  [[ "$bucket" =~ ^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$ ]] || die "the shared-files bucket name '$bucket' is not a plain bucket name"

  read -r -d '' MC_SCRIPT << 'EOS' || true
set -u
LC_ALL=C
export LC_ALL
BUCKET="${1:-}"
OP="${2:-}"
case "$OP" in count | delete) ;; *) exit 22 ;; esac
[ -n "${MINIO_ROOT_USER:-}" ] && [ -n "${MINIO_ROOT_PASSWORD:-}" ] || exit 21
case "$BUCKET" in '' | .* | -* | *[!a-z0-9.-]*) exit 22 ;; esac
CONFIG="$(mktemp -d)" || exit 14
trap 'rm -rf "$CONFIG"' EXIT
trap 'exit 143' HUP INT TERM
m() { mc --config-dir "$CONFIG" "$@"; }
is_ulid() {
  case "$1" in *[!0-9A-HJKMNP-TV-Z]*) return 1 ;; esac
  [ "${#1}" -eq 26 ]
}
export MC_HOST_local="http://$MINIO_ROOT_USER:$MINIO_ROOT_PASSWORD@localhost:9000"
m ls local > /dev/null 2>&1 < /dev/null || exit 10
m ls "local/$BUCKET" > /dev/null 2>&1 < /dev/null || exit 11
vinfo="$(m version info "local/$BUCKET" 2> /dev/null < /dev/null)" || exit 12
case "$vinfo" in *nabled* | *uspended*) exit 12 ;; *un-versioned* | *unversioned*) ;; *) exit 12 ;; esac
total=0
rc=0
while IFS= read -r id; do
  [ -n "$id" ] || continue
  is_ulid "$id" || exit 22
  for prefix in "$id/" "shared/$id/"; do
    listing="$(m ls --recursive "local/$BUCKET/$prefix" 2> /dev/null < /dev/null)" || exit 14
    n=0
    while IFS= read -r line; do
      [ -z "$line" ] || n=$((n + 1))
    done << LIST
$listing
LIST
    total=$((total + n))
    if [ "$OP" = delete ] && [ "$n" -gt 0 ]; then
      m rm --recursive --force "local/$BUCKET/$prefix" > /dev/null 2>&1 < /dev/null || rc=23
    fi
  done
done
[ "$rc" -eq 0 ] || exit "$rc"
printf '%s\n' "$total"
EOS

  mc_run() { printf '%s\n' "$uids" | compose_cmd exec -T minio sh -c "$MC_SCRIPT" sh "$bucket" "$1"; }
  mc_count() {
    local op=$1 rc=0 out
    out=$(mc_run "$op") || rc=$?
    case "$rc" in
      0) ;;
      10) die "cannot log in to MinIO inside the minio container with its root credentials; nothing was deleted or recorded" ;;
      11) die "bucket $bucket does not exist in MinIO (a backup without minio-data, or a different SHARED_FILES_S3_BUCKET); nothing was deleted or recorded" ;;
      12) die "bucket $bucket is or was versioned, or its versioning state could not be read; delete with --versions by hand; nothing was deleted or recorded" ;;
      14) die "MinIO answered with something unexpected; nothing was recorded" ;;
      21) die "the minio container has no MINIO_ROOT_USER / MINIO_ROOT_PASSWORD" ;;
      23) die "MinIO refused to delete at least one object; run again, nothing was recorded" ;;
      *) die "the MinIO step failed (exit $rc)" ;;
    esac
    [[ "$out" =~ ^[0-9]+$ ]] || die "MinIO answered with something other than a count; nothing was recorded"
    printf '%s\n' "$out"
  }

  [ -n "$(compose_cmd ps -q minio 2> /dev/null)" ] || die "the minio container is not running; start only the data stores first (postgres vault minio keycloak)"
  nentries=$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
  nobjects=$(mc_count count)
  echo "reapply-erasures: bucket $bucket holds $nobjects object(s) under the prefixes of the $nuids user id(s) in erasure-uids." >&2
  if [ "$apply" -eq 0 ]; then
    echo "reapply-erasures: dry run, nothing deleted. Run again with --apply to delete $nobjects object(s)." >&2
    exit 0
  fi

  mc_count delete > /dev/null
  left=$(mc_count count)
  [ "$left" -eq 0 ] || die "$left object(s) are still under those prefixes after the delete; nothing was recorded"
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  touch "$reapplied"
  chmod 600 "$reapplied"
  while IFS= read -r h; do
    grep -Fxq -- "$h minio" < <(awk '{print $1, $2}' "$reapplied") || printf '%s minio %s\n' "$h" "$stamp" >> "$reapplied"
  done <<< "$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u)"
  echo "reapply-erasures: MinIO is clean for $nentries entr$([ "$nentries" -eq 1 ] && echo y || echo ies) ($nobjects object(s) deleted); progress noted in $reapplied as minio." >&2
  echo "reapply-erasures: the marker $pending and $uidsfile stay and the proxy stays held back. Postgres rows are only re-opened (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 0
fi

if [ "$store" = computer ]; then
  load_erasure_uids
  project=$(compose_project)
  vol=${project}_computer-runtime-state
  [[ "$vol" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "the computer state volume name '$vol' is not a plain volume name"
  image=${MAGNET_BACKUP_IMAGE:-alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf}

  read -r -d '' VM_SCRIPT << 'EOS' || true
set -u
LC_ALL=C
export LC_ALL
STATE="${STATE_ROOT:-/state}"
OP="${1:-}"
case "$OP" in count | delete) ;; *) exit 22 ;; esac
[ -d "$STATE" ] || exit 11
is_ulid() {
  case "$1" in *[!0-9A-HJKMNP-TV-Z]*) return 1 ;; esac
  [ "${#1}" -eq 26 ]
}
ids=""
while IFS= read -r id; do
  [ -n "$id" ] || continue
  is_ulid "$id" || exit 22
  ids="$ids
$id"
done
ids="$ids
"
matched=0
unattributed=0
rc=0
for d in "$STATE"/firecracker/*/; do
  [ -e "$d" ] || continue
  d="${d%/}"
  name="${d##*/}"
  case "$name" in '' | *[!0-9A-HJKMNP-TV-Z]*) continue ;; esac
  [ "${#name}" -le 64 ] || continue
  [ -d "$d" ] && [ ! -L "$d" ] && [ ! -L "${d%/*}" ] || { unattributed=$((unattributed + 1)); continue; }
  owner=""
  if [ -f "$d/root/owner" ] && [ ! -L "$d/root/owner" ] && [ ! -L "$d/root" ]; then
    owner="$(head -c 64 "$d/root/owner" 2> /dev/null)" || owner=""
  fi
  if is_ulid "$owner"; then
    case "$ids" in
      *"
$owner
"*)
        matched=$((matched + 1))
        if [ "$OP" = delete ]; then
          rm -rf -- "$d" > /dev/null 2>&1 < /dev/null || rc=23
        fi
        ;;
    esac
  else
    unattributed=$((unattributed + 1))
  fi
done
[ "$rc" -eq 0 ] || exit "$rc"
printf '%s %s\n' "$matched" "$unattributed"
EOS

  vm_run() {
    printf '%s\n' "$uids" | docker run --rm -i --network none --read-only --security-opt no-new-privileges -v "$vol:/state" "$image" sh -c "$VM_SCRIPT" sh "$1"
  }
  vm_count() {
    local op=$1 rc=0 out
    out=$(vm_run "$op") || rc=$?
    case "$rc" in
      0) ;;
      11) die "the computer state volume holds no state directory; nothing was deleted or recorded" ;;
      22) die "the helper container refused an argument or a user id; nothing was deleted or recorded" ;;
      23) die "at least one VM directory could not be deleted; run again, nothing was recorded" ;;
      *) die "the computer state step failed (exit $rc); nothing was recorded" ;;
    esac
    [[ "$out" =~ ^[0-9]+\ [0-9]+$ ]] || die "the helper answered with something other than two counts; nothing was recorded"
    printf '%s\n' "$out"
  }

  docker volume inspect "$vol" > /dev/null 2>&1 || die "the volume $vol does not exist (a light-stack install, a backup without computer-runtime-state, or another COMPOSE_PROJECT_NAME); nothing was deleted or recorded"
  running=$(compose_cmd -p "$project" ps -q computer-runtime 2> /dev/null) || die "cannot ask docker compose whether computer-runtime runs; nothing was deleted or recorded"
  [ -z "$running" ] || die "computer-runtime is running; stop it first (docker compose stop computer-runtime): it must not hold or recreate VM directories while they are deleted"
  nentries=$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
  counts=$(vm_count count)
  read -r nmatch nunattr <<< "$counts"
  echo "reapply-erasures: the volume $vol holds $nmatch VM director$([ "$nmatch" -eq 1 ] && echo y || echo ies) owned by the $nuids user id(s) in erasure-uids, and $nunattr director$([ "$nunattr" -eq 1 ] && echo y || echo ies) with no readable owner." >&2
  if [ "$apply" -eq 0 ]; then
    echo "reapply-erasures: dry run, nothing deleted. Run again with --apply to delete $nmatch VM director$([ "$nmatch" -eq 1 ] && echo y || echo ies)." >&2
    exit 0
  fi

  vm_count delete > /dev/null
  counts=$(vm_count count)
  read -r nleft nunattr <<< "$counts"
  [ "$nleft" -eq 0 ] || die "$nleft VM director$([ "$nleft" -eq 1 ] && echo y || echo ies) of the listed users are still in $vol after the delete; nothing was recorded"
  [ "$nunattr" -eq 0 ] || die "$nunattr VM director$([ "$nunattr" -eq 1 ] && echo y || echo ies) in $vol with no readable owner file: this script cannot tell whose they are; the listed users' directories were deleted but nothing was recorded. Check computer.vm and delete them by hand, then run again"

  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  touch "$reapplied"
  chmod 600 "$reapplied"
  while IFS= read -r h; do
    grep -Fxq -- "$h computer-state" < <(awk '{print $1, $2}' "$reapplied") || printf '%s computer-state %s\n' "$h" "$stamp" >> "$reapplied"
  done <<< "$(printf '%s\n' "$uentries" | awk '{print $1}' | sort -u)"
  echo "reapply-erasures: computer-runtime-state is clean for $nentries entr$([ "$nentries" -eq 1 ] && echo y || echo ies) ($nmatch VM director$([ "$nmatch" -eq 1 ] && echo y || echo ies) deleted); progress noted in $reapplied as computer-state. The database rows of those VMs stay until the erasure worker removes them." >&2
  echo "reapply-erasures: the marker $pending and $uidsfile stay and the proxy stays held back. Postgres rows are only re-opened (deploy/backup/README.md, \"Erasures and restore\")." >&2
  exit 0
fi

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
echo "reapply-erasures: the marker $pending is NOT removed and the proxy stays held back. Remove it yourself only when every store has its note in $reapplied (deploy/backup/README.md, \"Erasures and restore\")." >&2
