#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
POLL_S="${MAGNET_STATUS_POLL_S:-3}"
COMPOSE=(docker compose --env-file .env --env-file deploy/compose/production.env
  -f docker-compose.yml -f deploy/compose/proxy.yml)
ONESHOTS=(
  bind-guard db-bootstrap temporal-schema temporal-init keycloak-realm-security vault-volume-init vault-init
  seed-agent minio-init computer-cold-tier-init spire-socket-init spire-agent-preflight spire-bootstrap
  migrate tls-init proxy-guard signup-guard erasure-guard
)
ONDEMAND=(seed-agent)

die() { echo "status: $*" >&2; exit 2; }
compose() { (cd "$ROOT" && "${COMPOSE[@]}" "$@"); }

usage() { echo "usage: $0 [--wait SECONDS] [--light] [--local]" >&2; exit 2; }

wait_s=0
light=0
local_mode=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --wait)
      [ "$#" -ge 2 ] || usage
      wait_s="$2"; shift 2 ;;
    --wait=*) wait_s="${1#--wait=}"; shift ;;
    --light) light=1; shift ;;
    --local) local_mode=1; shift ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
done
[[ "$wait_s" =~ ^[0-9]{1,4}$ ]] && [ "$wait_s" -le 3600 ] || die "--wait takes a whole number of seconds, 0 to 3600"
[[ "$POLL_S" =~ ^[0-9]{1,3}$ ]] && [ "$POLL_S" -ge 1 ] || die "MAGNET_STATUS_POLL_S must be a whole number of seconds, at least 1"

[ "$light" = 0 ] || [ "$local_mode" = 0 ] || die "--local and --light cannot be combined"
[ "$local_mode" = 0 ] || COMPOSE=(docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml)
[ "$light" != 1 ] || COMPOSE+=(-f deploy/compose/light.yml)

[ -f "$ROOT/.env" ] || die "no .env in $ROOT: this is not an install made by deploy/install.sh"
command -v docker >/dev/null 2>&1 || die "docker is not installed or not on PATH"

is_ondemand() {
  local s
  for s in "${ONDEMAND[@]}"; do [ "$s" != "$1" ] || return 0; done
  return 1
}

is_oneshot() {
  local s
  for s in "${ONESHOTS[@]}"; do [ "$s" != "$1" ] || return 0; done
  return 1
}

clean() { tr -cd 'A-Za-z0-9_.:|\n -'; }

list_services() {
  local out err err_file
  err_file="$(mktemp)"
  if ! out="$(compose config --services 2>"$err_file")"; then
    err="$(grep -oE 'required variable [A-Za-z_0-9]+ is missing' "$err_file" | sort -u || true)"
    rm -f "$err_file"
    if [ -n "$err" ]; then printf '%s\n' "$err" >&2; fi
    die "docker compose cannot read the configuration${err:+ (see above)}; fix .env first"
  fi
  rm -f "$err_file"
  printf '%s\n' "$out" | clean | grep -E '^[a-z0-9][a-z0-9_-]*$' || true
}

judge() {
  local kind="$1" state="$2" health="$3" code="$4"
  if [ "$kind" = oneshot ]; then
    case "$state" in
      exited | dead)
        if [ "$code" = 0 ]; then echo "ok exited 0"; else echo "bad exited with code ${code:-?}"; fi ;;
      *) echo "bad one-shot is $state, not finished" ;;
    esac
    return
  fi
  if [ "$state" != running ]; then
    case "$state" in
      exited | dead) echo "bad $state with code ${code:-?}, should be running" ;;
      *) echo "bad $state, should be running" ;;
    esac
    return
  fi
  case "$health" in
    "" ) echo "ok running (no healthcheck)" ;;
    healthy) echo "ok running (healthy)" ;;
    *) echo "bad running but health is $health" ;;
  esac
}

check_once() {
  local services ps_out svc kind found bad line label s state health code verdict
  services="$(list_services)"
  [ -n "$services" ] || die "docker compose lists no services: is deploy/compose/proxy.yml and docker-compose.yml intact?"
  ps_out="$(compose ps -a --format '{{.Service}}|{{.State}}|{{.Health}}|{{.ExitCode}}' 2>/dev/null | clean)" ||
    die "docker compose ps failed: is the Docker daemon running?"
  REPORT="" FAILED=0 TOTAL=0 UNCHECKED=0
  while IFS= read -r svc; do
    TOTAL=$((TOTAL + 1))
    if is_oneshot "$svc"; then kind=oneshot; else kind=long; fi
    found=0 bad=""
    while IFS='|' read -r s state health code; do
      [ "$s" = "$svc" ] || continue
      found=$((found + 1))
      verdict="$(judge "$kind" "$state" "$health" "$code")"
      case "$verdict" in
        ok*) label=OK line="${verdict#ok }" ;;
        *) bad=1 label=FAIL line="${verdict#bad }" ;;
      esac
      REPORT+="$(printf '%-5s %-24s %s' "$label" "$svc" "$line")"$'\n'
    done <<<"$ps_out"
    if [ "$found" = 0 ] && is_ondemand "$svc"; then
      UNCHECKED=$((UNCHECKED + 1))
      REPORT+="$(printf '%-5s %-24s %s' OK "$svc" "no container (started on demand with docker compose run --rm)")"$'\n'
    elif [ "$found" = 0 ]; then
      bad=1
      REPORT+="$(printf '%-5s %-24s %s' FAIL "$svc" "no container: never started or removed")"$'\n'
    fi
    if [ -n "$bad" ]; then FAILED=$((FAILED + 1)); fi
  done <<<"$services"
}

# Time is counted in polls, not read from the clock (bash's SECONDS has whole-second steps): at least wait_s
# seconds pass before the last check.
waited=0
while :; do
  check_once
  [ "$FAILED" = 0 ] && break
  [ "$waited" -lt "$wait_s" ] || break
  sleep "$POLL_S"
  waited=$((waited + POLL_S))
done

printf '%s' "$REPORT"
if [ "$FAILED" = 0 ] && [ "$UNCHECKED" = 0 ]; then
  echo "status: healthy: all $TOTAL services are running and healthy, or finished with exit code 0"
  exit 0
fi
if [ "$FAILED" = 0 ]; then
  # An on-demand one-shot run with --rm leaves no container, so whether its last run succeeded is unknown here.
  echo "status: healthy: $((TOTAL - UNCHECKED)) of $TOTAL services are running and healthy, or finished with exit code 0;" \
    "$UNCHECKED on-demand service(s) have no container, so their last run was not checked"
  exit 0
fi
echo "status: NOT healthy: $FAILED of $TOTAL services failed (the lines marked FAIL above)" >&2
# The first FAIL line names the service to read first. The command is the installer's flags plus `logs`, run from the
# install directory. This script prints no log itself, so no secret is copied by it.
first_failed="$(printf '%s' "$REPORT" | awk '$1 == "FAIL" { print $2; exit }')"
echo "status: to read why a service failed, run this in $ROOT (SERVICE is the name on a FAIL line):" >&2
echo "status:   ${COMPOSE[*]} logs --tail 50 ${first_failed:-SERVICE}" >&2
echo "status: this script does not print or save logs itself. Read them before you share them: they can hold secrets." >&2
exit 1
