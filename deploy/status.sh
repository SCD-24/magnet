#!/usr/bin/env bash
# One command that says whether the whole Compose stack of a deploy/install.sh install is healthy (#1020).
#
#   deploy/status.sh [--wait SECONDS] [--light] [--local]
#
# Exit 0 only when every service that Compose would start for this install is in the state it should be in.
# Exit 1 when at least one is not (the list says which and why), 2 when the script cannot tell (no .env, no
# docker, Compose cannot read the configuration).
#
# For each service of `docker compose config --services` (the services of the active profiles, so the opt-in
# `apps`, `temporal-ui` and `tools` services count only when COMPOSE_PROFILES asks for them):
#   long-running  must be `running`, and when it has a healthcheck, `healthy` (not `starting`, not `unhealthy`).
#   one-shot      must have run and `exited` with code 0 (ONESHOTS below; the services with `restart: 'no'`).
#   either        a service with no container at all fails: it was never started. The one exception is an
#                 on-demand one-shot (ONDEMAND below: seed-agent), which is run by hand with `--rm` and leaves
#                 no container: it shows OK "no container" when COMPOSE_PROFILES=tools lists it.
#
# --wait SECONDS   keep checking, every MAGNET_STATUS_POLL_S seconds (default 3), until the stack is healthy or
#                  SECONDS have passed (0 to 3600, default 0 = check once). Use it right after install or update,
#                  while healthchecks are still `starting`. Only the last round is printed.
#
# --light          the install runs the light override (deploy/compose/light.yml, #1017): add it to the Compose
#                  command, so minio, minio-init and the computer services are not expected. Without it a light
#                  install shows those services as FAIL (no container). Same flag as deploy/update.sh --light.
#
# --local          the install is `deploy/install.sh local` (no proxy overlay): use its Compose flags. It does not
#                  combine with --light.
#
# It uses the installer's Compose flags, like update.sh and uninstall.sh. It prints service names, states and exit
# codes only: never a log line, an environment value or a secret.
#
# This looks at Compose from inside the server. It does not prove that the proxy answers on your domain or that a
# login works: run deploy/acceptance.sh from another host for that.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
POLL_S="${MAGNET_STATUS_POLL_S:-3}"
# The installer's flags. Without production.env and proxy.yml the guards are dropped.
COMPOSE=(docker compose --env-file .env --env-file deploy/compose/production.env
  -f docker-compose.yml -f deploy/compose/proxy.yml)
# Services that run once and exit (every `restart: 'no'` service). scripts/status.test.mjs checks this list against
# the Compose files, so a new one-shot that is not listed here fails the test instead of the install.
ONESHOTS=(
  bind-guard db-bootstrap temporal-schema temporal-init keycloak-realm-security vault-volume-init vault-init
  seed-agent minio-init computer-cold-tier-init spire-socket-init spire-agent-preflight spire-bootstrap
  migrate tls-init proxy-guard signup-guard erasure-guard
)
# One-shots that an operator starts by hand with `docker compose run --rm` (seed-agent, profile `tools`). The
# container is removed when the run ends, so having no container is the normal state, not a failure. A container
# that does exist (a run without --rm, or one still running) is judged like any other one-shot.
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
# A local install has no proxy overlay (that one needs MAGNET_REALM_DIR, which a local install does not render).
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

# Keep only characters that a service name, a state or a number can hold, so that nothing odd reaches the terminal.
clean() { tr -cd 'A-Za-z0-9_.:|\n -'; }

# The services Compose would start. Its stderr can hold a secret (a failed `config` prints values), so only the
# names of missing variables are shown, as update.sh does.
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

# Verdict for one container: prints "ok TEXT" or "bad TEXT". $1 kind (oneshot|long), $2 state, $3 health, $4 exit code.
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

# One round: sets REPORT (the lines) and FAILED (how many services failed) and TOTAL.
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
