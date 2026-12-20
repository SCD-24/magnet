#!/bin/sh
set -eu

: "${SQL_HOST:?SQL_HOST is required}"
: "${SQL_PORT:?SQL_PORT is required}"
: "${SQL_PASSWORD:?SQL_PASSWORD is required}"
: "${DBNAME:?DBNAME is required}"
: "${VISIBILITY_DBNAME:?VISIBILITY_DBNAME is required}"
schema_root="${TEMPORAL_SCHEMA_ROOT:-/etc/temporal/schema/postgresql/v12}"
tries="${TEMPORAL_SCHEMA_TRIES:-60}"
pause="${TEMPORAL_SCHEMA_SLEEP:-2}"
allow_update="${TEMPORAL_SCHEMA_ALLOW_UPDATE:-false}"
initial_version=0.0
script_dir=$(dirname "$0") || exit 1
empty_check_sql="$script_dir/empty-check.sql"
not_empty_marker='temporal-schema: database is not empty'

require_int() {
  case "$2" in
    '' | *[!0-9]*) ;;
    *) if [ "$2" -ge "$3" ]; then return; fi ;;
  esac
  echo "temporal-schema: $1 must be an integer >= $3, got '$2'" >&2
  exit 1
}

wait_for_postgres() {
  attempt=0
  until nc -z "$SQL_HOST" "$SQL_PORT" >/dev/null 2>&1; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge "$tries" ]; then
      echo "temporal-schema: postgres at $SQL_HOST:$SQL_PORT did not become reachable" >&2
      exit 1
    fi
    sleep "$pause"
  done
}

latest_version() {
  ls "$1" | sed -n 's/^v\([0-9][0-9]*\.[0-9][0-9]*\)$/\1/p' | sort -t . -k 1,1n -k 2,2n | tail -n 1
}

current_version() {
  out=$(temporal-sql-tool --db "$1" update-schema -d "$2" -v "$initial_version" 2>&1) || true
  found=$(printf '%s\n' "$out" |
    sed -n "s/.*start version '\([^']*\)' must be less than end version.*/found:\1/p" | head -n 1)
  case "$found" in
    found:*)
      echo "${found#found:}"
      return
      ;;
  esac
  case "$out" in
    *'relation \"schema_version\" does not exist'* | *'schema version:sql: no rows in result set'* | \
      *"Start version '$initial_version' is equal to end version '$initial_version'"*)
      echo unversioned
      return
      ;;
  esac
  echo "temporal-schema: $1: cannot read the current schema version; temporal-sql-tool said:" >&2
  printf '%s\n' "$out" >&2
  exit 1
}

is_empty() {
  status=0
  out=$(temporal-sql-tool --db "$1" setup-schema --disable-versioning -f "$empty_check_sql" 2>&1) ||
    status=$?
  if [ "$status" -eq 0 ]; then return 0; fi
  case "$out" in *"pq: $not_empty_marker (P0001)"*) return 1 ;; esac
  echo "temporal-schema: $1: cannot check whether the database is empty; temporal-sql-tool said:" >&2
  printf '%s\n' "$out" >&2
  exit 1
}

is_version() {
  case "$1" in
    *[!0-9.]* | .* | *. | *.*.* | *..*) return 1 ;;
    *.*) return 0 ;;
    *) return 1 ;;
  esac
}

version_cmp() {
  for v in "$1" "$2"; do
    if ! is_version "$v"; then
      echo "temporal-schema: '$v' is not a numeric X.Y schema version" >&2
      exit 1
    fi
  done
  a_major="${1%%.*}" a_minor="${1#*.}" b_major="${2%%.*}" b_minor="${2#*.}"
  if [ "$a_major" -ne "$b_major" ]; then
    if [ "$a_major" -lt "$b_major" ]; then echo -1; else echo 1; fi
  elif [ "$a_minor" -ne "$b_minor" ]; then
    if [ "$a_minor" -lt "$b_minor" ]; then echo -1; else echo 1; fi
  else
    echo 0
  fi
}

refuse_unversioned() {
  echo "temporal-schema: refusing to touch database $1: it has tables (it is not empty) but no" >&2
  echo "  readable Temporal schema version (no schema_version table, no row for this database name," >&2
  echo "  or version 0.0), so it cannot be classified safely. TEMPORAL_SCHEMA_ALLOW_UPDATE does not" >&2
  echo "  apply. Restore the version row, or, if this was an interrupted first setup with no data," >&2
  echo "  empty the database and re-run temporal-schema." >&2
  exit 1
}

refuse_behind() {
  if [ "$allow_update" = true ]; then
    echo "temporal-schema: $1: schema $2 is older than $3; TEMPORAL_SCHEMA_ALLOW_UPDATE=true, updating" >&2
    echo update
    return
  fi
  echo "temporal-schema: refusing to update database $1 from schema version $2 to $3." >&2
  echo "  Temporal must be upgraded one server minor version at a time (1.25 -> 1.26 -> ...)." >&2
  echo "  Step this database through every earlier temporalio/server minor first. Once it is at the" >&2
  echo "  previous minor, re-run temporal-schema once with TEMPORAL_SCHEMA_ALLOW_UPDATE=true." >&2
  echo "  If an earlier temporal-schema run was interrupted part-way through a first setup of this" >&2
  echo "  database, the opt-in finishes it." >&2
  exit 1
}

plan_action() {
  dir="$schema_root/$2/versioned"
  latest=$(latest_version "$dir") || exit 1
  if [ -z "$latest" ]; then
    echo "temporal-schema: $1: no versioned schema found under $dir" >&2
    exit 1
  fi
  current=$(current_version "$1" "$dir") || exit 1
  if [ "$current" = unversioned ]; then
    if is_empty "$1"; then echo setup; else refuse_unversioned "$1"; fi
    return
  fi
  cmp=$(version_cmp "$current" "$latest") || exit 1
  case "$cmp" in
    0) echo skip ;;
    -1) refuse_behind "$1" "$current" "$latest" ;;
    *)
      echo "temporal-schema: refusing to touch database $1: its schema version $current is newer" >&2
      echo "  than $latest, the latest this admin-tools image ships. Use a matching (newer) image." >&2
      exit 1
      ;;
  esac
}

apply_action() {
  dir="$schema_root/$3/versioned"
  case "$1" in
    skip) echo "temporal-schema: $2: schema is already at the latest version; nothing to do" ;;
    setup)
      echo "temporal-schema: $2: empty database; creating the schema from $dir"
      temporal-sql-tool --db "$2" setup-schema -v "$initial_version"
      temporal-sql-tool --db "$2" update-schema -d "$dir"
      ;;
    update)
      echo "temporal-schema: $2: applying schema updates from $dir"
      temporal-sql-tool --db "$2" update-schema -d "$dir"
      ;;
    *)
      echo "temporal-schema: $2: unknown action '$1'" >&2
      exit 1
      ;;
  esac
}

require_int TEMPORAL_SCHEMA_TRIES "$tries" 1
require_int TEMPORAL_SCHEMA_SLEEP "$pause" 0
wait_for_postgres
main_action=$(plan_action "$DBNAME" temporal) || exit 1
visibility_action=$(plan_action "$VISIBILITY_DBNAME" visibility) || exit 1
apply_action "$main_action" "$DBNAME" temporal
apply_action "$visibility_action" "$VISIBILITY_DBNAME" visibility
echo "temporal-schema: schemas are at the latest version"
