#!/usr/bin/env bash
set -euo pipefail
umask 077

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

if [ -n "${PG_BIN:-}" ]; then
  PATH="$PG_BIN:$PATH"
elif ! command -v initdb >/dev/null; then
  newest=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1 || true)
  if [ -n "$newest" ]; then PATH="$newest:$PATH"; fi
fi
for tool in initdb pg_ctl psql pnpm; do
  command -v "$tool" >/dev/null || { echo "check-migrate-as-magnet: '$tool' not found (set PG_BIN)" >&2; exit 2; }
done

port=${PG_PORT:-}
if [ -z "$port" ]; then
  port=45432
  while (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; do port=$((port + 1)); done
fi
case "$port" in
  '' | *[!0-9]*) echo "check-migrate-as-magnet: PG_PORT must be a number" >&2; exit 2 ;;
esac
if [ "$port" -lt 1 ] || [ "$port" -gt 65535 ]; then
  echo "check-migrate-as-magnet: PG_PORT must be between 1 and 65535" >&2
  exit 2
fi
port=$((10#$port))

work=$(mktemp -d "${TMPDIR:-/tmp}/migrate-as-magnet.XXXXXX")
cleanup() {
  pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' >"$work/pw"
PGPASSWORD=$(cat "$work/pw")
export PGPASSWORD
initdb -D "$work/data" -U postgres --auth=scram-sha-256 --pwfile="$work/pw" >/dev/null
rm -f "$work/pw"
pg_ctl -D "$work/data" -l "$work/server.log" -w \
  -o "-h 127.0.0.1 -p $port -k ''" start >/dev/null || { cat "$work/server.log" >&2; exit 1; }

export PGHOST=127.0.0.1 PGPORT=$port POSTGRES_USER=postgres
for v in TEMPORAL KEYCLOAK MAGNET EVENT_INGESTION PLATFORM_API RUNTIME AGENT_WORKER MEMORY_ENGINE AGENT_REGISTRY TASK_SCHEDULER COMPUTER_RUNTIME TOOL_REGISTRY POLICY_GUARD; do
  export "${v}_DB_PASSWORD=check-only"
done
bash infra/postgres/init/01-databases.sh >/dev/null

privileged=$(psql -U postgres -Atc "SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname = 'magnet'")
if [ "$privileged" != "f" ]; then
  echo "check-migrate-as-magnet: role magnet is a superuser or has BYPASSRLS; the check would prove nothing" >&2
  exit 1
fi

unset PGPASSWORD
export DATABASE_URL="postgres://magnet:check-only@127.0.0.1:$port/magnet"
count=$(ls db/migrations/*.sql | wc -l | tr -d ' ')

pnpm db:migrate 2>&1 | tee "$work/first.out"
grep -q "applied $count migration(s)" "$work/first.out" || {
  echo "check-migrate-as-magnet: FAILED: first run did not apply all $count migrations as magnet" >&2
  exit 1
}
pnpm db:migrate 2>&1 | tee "$work/second.out"
grep -q "applied 0 migration(s)" "$work/second.out" || {
  echo "check-migrate-as-magnet: FAILED: second run applied migrations again (not idempotent)" >&2
  exit 1
}
echo "check-migrate-as-magnet: OK ($count migrations applied as magnet, then 0)"
