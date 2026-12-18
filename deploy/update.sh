#!/usr/bin/env bash
# Update and roll back a Compose install made with deploy/install.sh (#1020, S7 design check items 1-8, 13-16).
#
#   deploy/update.sh --ref v1.2.3 --out /path/to/backups --recipient age1...
#   deploy/update.sh --rollback --out /path/to/backups --identity /path/to/age-key.txt [--sha256 HEX] [--yes]
#
# Update, in this order. Nothing is changed before step 5; a failure up to step 4 leaves the install as it was.
#   1. Checks: clean git tree, a mode-600 .env that `install.sh --verify` accepts, an image tag that is pinned
#      (or --build-from-checkout), and a --ref that is a tag or a commit and a fast-forward of HEAD.
#   2. `git fetch`, so the --ref check in 1 sees the release.
#   3. An encrypted backup with deploy/backup/backup.sh. If it fails, or leaves no non-empty file with a
#      checksum, the update stops. There is no way to skip it. The backup path, its sha256 and the commit
#      before the update go to OUT/update.log (mode 600), which --rollback reads.
#   4. `git merge --ff-only` to the commit of --ref, and a check that Compose still has every variable it needs.
#   5. Vault first when infra/vault/config.hcl or entrypoint.sh changed: recreate `vault`, wait until healthy.
#   6. Pull the third-party images, build the Magnet images from the checkout (as install.sh does), then
#      `up -d --build` with the installer's flags. Every service waits for the one-shot `migrate`.
#   7. Check the exit codes of `migrate`, `vault-init` and `signup-guard`, then `install.sh --verify`.
#      Exit 0: updated. Exit 5: the proxy is held back because live sign-up is open (not retried; see
#      deploy/proxy/README.md, "After a restore"). Exit 1: failed; the message says how to roll back.
#
# What it never does: write or regenerate a value of .env, re-render or delete the realm, touch a volume
# (no `down -v`, no `volume rm`), run `generate-root` or unseal Vault, read the unseal key, print a secret,
# run migrations a second way (the `migrate` service is the only way), or use `set -x`.
#
# Migrations only go forward, so the backup is the way back. --rollback (needs --identity, the age PRIVATE key,
# every time: it is never stored or copied; take it off the server again afterwards) stops the stack, checks
# out the commit recorded before the update, restores the pre-update backup with that checkout's restore.sh
# --force, renders the realm and starts the stack again. Whatever was written after the update is lost, so it
# asks you to type ROLLBACK (or give --yes without a terminal).
#
# Options:
#   --ref REF               the release to update to: a tag, or a commit (7-40 hex digits). Not a branch.
#   --out DIR               directory for backups and update.log (mode 700). Required. Put it OUTSIDE the
#                           repository: the lock file, update.log or a backup inside it make the git tree dirty,
#                           and the next update refuses to run.
#   --recipient KEY         age post-quantum public key (age1pq1..., age 1.3.0 or newer) for the backup; repeatable.
#                           MAGNET_BACKUP_RECIPIENT also works.
#   --recipient-file FILE   age recipients file (post-quantum keys only); repeatable.
#   --allow-legacy-recipient  pass to backup.sh: accept a classical age1..., ssh-ed25519 or ssh-rsa recipient. Without it
#                           such a recipient stops the update at step 3 (the backup), before anything is changed.
#   --skip-vm-image         pass to backup.sh: leave out .agent-vm-image.
#   --light                 the install runs the light override (deploy/compose/light.yml, #1017): add it to every
#                           Compose command of this script (update and rollback) and pass --light to backup.sh.
#                           Without it this script runs the full stack, so an update of a light install would start
#                           MinIO and the computer services again. install.sh does not know the override; status.sh takes the same --light.
#   --keep N                pass to backup.sh: after the pre-update backup is complete, delete older backups in --out
#                           and keep the newest N (N is at least 2; the rollback target is never deleted, see
#                           deploy/backup/backup.sh). If the rotation fails, backup.sh exits 1 and the update stops
#                           before it changes anything, as for any failed backup (the new backup is kept).
#   --max-age-days D       pass to backup.sh: after the pre-update backup is complete, delete backups in --out older than
#                           D days by the time in the file name (D at least 1). The retention limit: it also deletes an
#                           old rollback target, which is exempt only while younger than D. See deploy/backup/backup.sh.
#   --build-from-checkout   needed while MAGNET_IMAGE_TAG is unset or one of "", dev, latest (not a pinned
#                           release). The Magnet images are built from this checkout in every case; they are
#                           not signed or pinned by digest, so they are as good as the commit you named.
#   --rollback              roll back to the state before the last update recorded in OUT/update.log.
#   --identity FILE         rollback: the age private key.
#   --sha256 HEX            rollback: sha256 of the backup that you recorded off this server (preferred over
#                           the one in update.log, which only protects against corruption).
#   --yes                   rollback: confirm without a terminal.
#   MAGNET_UPDATE_WAIT_S    seconds to wait for Vault and for the one-shot services (default 300).
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WAIT_S="${MAGNET_UPDATE_WAIT_S:-300}"
POLL_S="${MAGNET_UPDATE_POLL_S:-3}"
# The installer's flags. Without production.env and proxy.yml the guards are dropped.
COMPOSE=(docker compose --env-file .env --env-file deploy/compose/production.env
  -f docker-compose.yml -f deploy/compose/proxy.yml)
# backup.sh and restore.sh run their own `docker compose ps|stop|start`; these make them see the proxy overlay
# and production.env too, so the proxy containers are stopped for a consistent copy.
export COMPOSE_FILE="$ROOT/docker-compose.yml:$ROOT/deploy/compose/proxy.yml"
export COMPOSE_ENV_FILES="$ROOT/.env,$ROOT/deploy/compose/production.env"
LIGHT=0
BACKUP_RE='^magnet-backup-[0-9]{8}T[0-9]{6}Z\.tar\.age$'

die() { echo "update: $*" >&2; exit 1; }
say() { echo "update: $*"; }
compose() { (cd "$ROOT" && "${COMPOSE[@]}" "$@"); }
# --light (set in main before anything runs): the override goes into our own Compose calls and into the ones that
# backup.sh and restore.sh make through COMPOSE_FILE.
use_light() {
  COMPOSE+=(-f deploy/compose/light.yml)
  export COMPOSE_FILE="$COMPOSE_FILE:$ROOT/deploy/compose/light.yml"
}

LOG=
# One line per step: names, exit codes, commits, the backup file name and its sha256. Never a secret.
log_rec() { [ -z "$LOG" ] || printf '%s %s\n' "$(date -u +%Y%m%dT%H%M%SZ)" "$*" >>"$LOG"; }

sha_of() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

env_value() { grep -E "^$1=" "$ROOT/.env" | tail -n 1 | cut -d= -f2- || true; }

dirty() { [ -n "$(git -C "$ROOT" status --porcelain)" ]; }

# Start of the `up` phase (UTC, to the second). Set by do_update after the backup, which stops and starts the
# stack itself.
RUN_START=

now_utc() { date -u +%Y-%m-%dT%H:%M:%S; }

# "exited <code>" of a one-shot, waiting for it to finish. $2 is the exit code of `up`. Prints: a number, missing
# (no container), stale or timeout. When `up` failed, a container last started before RUN_START is left over from
# an earlier run (for example the build failed and `up` started nothing): its exit code says nothing about this
# run, so it counts as stale and is not waited for. When `up` succeeded the one-shot was part of it and its exit
# code is read whichever container it is.
oneshot_exit() {
  local svc="$1" up_rc="${2:-0}" id st state code started waited=0 seen fresh
  while :; do
    seen=0 fresh=0
    while IFS= read -r id; do
      [ -n "$id" ] || continue
      seen=1
      st="$(docker inspect --format '{{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}}' "$id" 2>/dev/null || true)"
      read -r state code started <<<"$st"
      started="$(printf '%s' "${started:0:19}" | tr -dc 0-9)"
      if [ "$up_rc" != 0 ]; then
        [ -n "$started" ] && [ "$started" -ge "$(printf '%s' "$RUN_START" | tr -dc 0-9)" ] || continue
      fi
      fresh=1
      case "$state" in
        exited | dead) echo "$code"; return ;;
      esac
    done < <(compose ps -a -q "$svc" 2>/dev/null || true)
    if [ "$seen" = 0 ]; then echo missing; return; fi
    if [ "$fresh" = 0 ]; then echo stale; return; fi
    [ "$waited" -lt "$WAIT_S" ] || { echo timeout; return; }
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

# True when every long-running service the proxy waits for is running.
others_running() {
  local svc id
  for svc in keycloak web-app platform-api event-ingestion; do
    id="$(compose ps -q "$svc" 2>/dev/null | head -n 1 || true)"
    [ -n "$id" ] || return 1
    [ "$(docker inspect --format '{{.State.Running}}' "$id" 2>/dev/null || true)" = true ] || return 1
  done
}

wait_vault_healthy() {
  local id h waited=0
  while :; do
    id="$(compose ps -q vault 2>/dev/null | head -n 1 || true)"
    if [ -n "$id" ]; then
      h="$(docker inspect --format '{{.State.Health.Status}}' "$id" 2>/dev/null || true)"
      [ "$h" != healthy ] || return 0
    fi
    [ "$waited" -lt "$WAIT_S" ] || return 1
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

# Compose refuses to run without a variable the .env must set (`:?set in .env`). Names only: plain
# `docker compose config` would print every secret, so its output is discarded and only the names of missing
# variables are taken from its error.
check_compose_vars() {
  local err
  if err="$(compose config --quiet 2>&1 >/dev/null)"; then return 0; fi
  err="$(printf '%s\n' "$err" | grep -oE 'required variable [A-Za-z_0-9]+ is missing' | sort -u || true)"
  if [ -n "$err" ]; then printf '%s\n' "$err" >&2; else echo "update: docker compose cannot read the configuration (its message is not shown: it can hold a secret)" >&2; fi
  return 1
}

# Pinned = set, and not empty, dev or latest. Echoes pinned or unpinned.
tag_state() {
  local tag
  if [ "${MAGNET_IMAGE_TAG+x}" = x ]; then tag="$MAGNET_IMAGE_TAG"
  elif grep -qE '^MAGNET_IMAGE_TAG=' "$ROOT/.env"; then tag="$(env_value MAGNET_IMAGE_TAG)"
  else tag=""; fi
  tag="${tag%\"}"; tag="${tag#\"}"; tag="${tag%\'}"; tag="${tag#\'}"
  case "$(printf '%s' "$tag" | tr 'A-Z' 'a-z')" in "" | dev | latest) echo unpinned ;; *) echo pinned ;; esac
}

# Check the one-shots after `up` and say what happened. $1 is the exit code of `up`.
# Prints nothing and returns 0 on success, 5 when the proxy is held back, 1 on failure.
check_started() {
  local up_rc="$1" mig vi sg eg
  mig="$(oneshot_exit migrate "$up_rc")"
  vi="$(oneshot_exit vault-init "$up_rc")"
  sg="$(oneshot_exit signup-guard "$up_rc")"
  eg="$(oneshot_exit erasure-guard "$up_rc")"
  log_rec "check migrate=$mig vault-init=$vi signup-guard=$sg erasure-guard=$eg up=$up_rc"
  say "migrate exit: $mig, vault-init exit: $vi, signup-guard exit: $sg, erasure-guard exit: $eg, docker compose up exit: $up_rc"
  if [ "$mig" != 0 ]; then echo "update: the database migration did not complete (migrate: $mig). Services that need it are not running." >&2; return 1; fi
  if [ "$vi" != 0 ]; then echo "update: vault-init did not complete (exit $vi): model-gateway, oauth-broker and egress-proxy cannot start. Read the vault-init container log yourself to see why (this script does not print or save it)." >&2; return 1; fi
  if [ "$sg" = 5 ]; then
    # `up` exits non-zero in this case too (the proxy depends on signup-guard). That is only the held-back proxy
    # when the rest of the stack is running; otherwise it is a failed start and must not look like one.
    if [ "$up_rc" != 0 ] && ! others_running; then
      echo "update: signup-guard exited 5, but docker compose up failed (exit $up_rc) and keycloak, web-app, platform-api and event-ingestion are not all running: this is a failed start, not only a held-back proxy." >&2
      return 1
    fi
    echo "update: PROXY HELD BACK: live sign-up (or the magnet-web redirects) is not closed in Keycloak, so the proxy did not start. Not retried. Close it as described in deploy/proxy/README.md ('After a restore'), then start the stack again with the installer's command." >&2
    return 5
  fi
  if [ "$eg" = 6 ]; then
    # Same shape as the signup-guard case: `up` exits non-zero because the proxy waits on the guard (#179, D4).
    if [ "$up_rc" != 0 ] && ! others_running; then
      echo "update: erasure-guard exited 6, but docker compose up failed (exit $up_rc) and keycloak, web-app, platform-api and event-ingestion are not all running: this is a failed start, not only a held-back proxy." >&2
      return 1
    fi
    echo "update: PROXY HELD BACK: completed account erasures have not been re-applied to the restored data (deploy/rendered/erasure-pending exists), so the proxy did not start. The guard holds back only the proxy: every other service is running and can still act for those accounts. Stop the stack, run install.sh --render-realm, erase those accounts again by hand with only the data stores (postgres, vault, minio, keycloak) running, delete that file, then start the stack again with the installer's command (deploy/backup/README.md, 'Erasures and restore')." >&2
    return 5
  fi
  if [ "$sg" != 0 ]; then echo "update: signup-guard did not pass (exit $sg; stale or missing means it did not run in this update), so the proxy is not up." >&2; return 1; fi
  if [ "$eg" != 0 ]; then echo "update: erasure-guard did not pass (exit $eg; stale or missing means it did not run in this update), so the proxy is not up." >&2; return 1; fi
  if [ "$up_rc" != 0 ]; then echo "update: docker compose up failed (exit $up_rc)" >&2; return 1; fi
  return 0
}

# Bring the stack up the way install.sh does. The third-party images are pulled (the ones with a build section
# are not: `--ignore-buildable`), the Magnet images are built from the checkout, as install.sh does. Returns 11
# when the pull fails, before anything is started, otherwise the exit code of `up`.
start_stack() {
  local rc=0
  say "pulling the images that are not built here"
  compose pull --ignore-buildable --quiet || return 11
  say "building the images from the checkout and starting the stack"
  compose up -d --build || rc=$?
  return "$rc"
}

do_update() {
  local ref="$1" out="$2" skip_vm="$3" build_ck="$4" keep="$5" legacy="$6" max_age="$7"
  shift 7
  local -a backup_args=("$@")
  [ -n "$ref" ] || die "--ref is required: the tag or commit to update to"
  [ -n "$out" ] || die "--out DIR is required: backups and update.log go there"
  [ "${#backup_args[@]}" -gt 0 ] || [ -n "${MAGNET_BACKUP_RECIPIENT:-}" ] || die "a backup is taken first and is always encrypted: give --recipient or --recipient-file"
  # --keep is added only after the recipient check above: on its own it is not a recipient (#1020, infosec I1/N1).
  [ -z "$keep" ] || backup_args+=(--keep "$keep")
  [ -z "$max_age" ] || backup_args+=(--max-age-days "$max_age")
  # Like --keep, the legacy flag is not a recipient (the check above); it reaches backup.sh unchanged, next to --recipient.
  [ "$legacy" != 1 ] || backup_args+=(--allow-legacy-recipient)
  command -v git >/dev/null || die "git is not installed"
  command -v docker >/dev/null || die "docker is not installed"
  [ -f "$ROOT/.env" ] || die "no $ROOT/.env: this is not an install made by deploy/install.sh"

  # 1. Checks. Nothing is changed.
  dirty && die "the git tree is not clean (git status --porcelain). Local edits to infra/vault, infra/keycloak-upgrade or the compose files would run with root or Keycloak's trust. Commit or discard them first."
  bash "$ROOT/deploy/install.sh" --verify || die "install.sh --verify failed; fix the install first. Nothing was changed."
  local mode
  mode="$(tag_state)"
  if [ "$mode" = unpinned ] && [ "$build_ck" != 1 ]; then
    die "MAGNET_IMAGE_TAG is unset, empty, dev or latest: that is not a pinned release. Set it to the release tag, or pass --build-from-checkout to build the images from this checkout. Nothing was changed."
  fi
  local sha
  if [[ "$ref" =~ ^[0-9a-fA-F]{7,40}$ ]]; then sha="$ref"
  elif [[ "$ref" =~ ^[A-Za-z0-9][A-Za-z0-9._/+-]*$ ]]; then sha="refs/tags/$ref"
  else die "--ref must be a tag or a commit"; fi

  # 2. Fetch, then require a fast-forward, so a bad ref stops the update before the stack is touched.
  say "fetching"
  git -C "$ROOT" fetch --tags --quiet origin || die "git fetch failed. Nothing was changed."
  local old new
  old="$(git -C "$ROOT" rev-parse HEAD)"
  new="$(git -C "$ROOT" rev-parse --verify --quiet "$sha^{commit}")" || die "'$ref' is not a tag or a commit of this repository. Nothing was changed."
  [ "$new" != "$old" ] || die "already at $ref ($old): nothing to update"
  git -C "$ROOT" merge-base --is-ancestor "$old" "$new" || die "$ref ($new) is not a fast-forward of HEAD ($old): the checkout has diverged or '$ref' is older. Nothing was changed."

  # 3. The backup. Any failure stops here.
  mkdir -p "$out"
  chmod 700 "$out"
  LOG="$out/update.log"
  [ -e "$LOG" ] || : >"$LOG"
  chmod 600 "$LOG"
  # The Magnet images are built from the checkout in both modes, so the notice is always true.
  say "images: built from this checkout at $new (not signed, not pinned by digest; there is no release signature to check yet)"
  say "backing up first (the stack is stopped for a moment)"
  local -a vm=()
  [ "$skip_vm" = 1 ] && vm=(--skip-vm-image)
  [ "$LIGHT" != 1 ] || vm+=(--light)
  local text file path
  if ! text="$(bash "$ROOT/deploy/backup/backup.sh" "${backup_args[@]}" "${vm[@]}" --out "$out")"; then
    log_rec "backup-failed from=$old to=$new"
    die "the backup failed: the update is stopped and nothing was changed (backup.sh refuses a classical or ssh recipient, and an age older than 1.3.0, unless --allow-legacy-recipient is given; its message is above)"
  fi
  printf '%s\n' "$text"
  file="$(printf '%s\n' "$text" | sed -n 's/^backup: wrote \(.*\) (mode .*/\1/p' | tail -n 1)"
  path="$out/$(basename -- "$file")"
  [[ "$(basename -- "$path")" =~ $BACKUP_RE ]] && [ -f "$path" ] && [ -s "$path" ] && [ -s "$path.sha256" ] \
    || { log_rec "backup-failed from=$old to=$new"; die "the backup left no complete file in $out: the update is stopped and nothing was changed"; }
  local sum
  sum="$(sha_of "$path")"
  log_rec "pre-update file=$(basename -- "$path") sha256=$sum commit=$old to=$new"
  say "pre-update backup: $path"
  say "pre-update backup sha256: $sum (recorded in $LOG; keep your own copy off this server)"

  # 4. Move the checkout. A fast-forward on a clean tree cannot lose local work.
  git -C "$ROOT" merge --ff-only --quiet "$new" || die "git merge --ff-only failed. The checkout is unchanged."
  log_rec "merged from=$old to=$new"
  say "checkout: $old -> $new"
  if ! check_compose_vars; then
    git -C "$ROOT" reset --hard --quiet "$old"
    log_rec "failed step=compose-vars; checkout put back to $old"
    die "$ref needs a variable that .env does not set (names above). The checkout is back at $old and the running stack was not touched. Add the variable to .env by hand (never change an existing value), then run the update again."
  fi
  if ! git -C "$ROOT" diff --quiet "$old" "$new" -- infra/keycloak/magnet-realm.json; then
    say "note: the realm template changed. The live realm is not re-imported or re-rendered by an update; read docs/release-notes.md."
  fi

  # 5. Vault first when its config or entrypoint changed (it reads them only at start).
  if ! git -C "$ROOT" diff --quiet "$old" "$new" -- infra/vault/config.hcl infra/vault/entrypoint.sh; then
    say "Vault config or entrypoint changed: recreating vault first (its volumes are kept)"
    compose up -d --force-recreate vault || fail_update "recreating vault failed" "$out"
    wait_vault_healthy || fail_update "vault is not healthy after ${WAIT_S}s" "$out"
  fi

  # 6 and 7. Start, check, verify.
  local rc=0 up_rc=0
  RUN_START="$(now_utc)"
  start_stack || up_rc=$?
  if [ "$up_rc" = 11 ]; then fail_update "docker compose pull failed; nothing was started" "$out"; fi
  check_started "$up_rc" || rc=$?
  if [ "$rc" = 1 ]; then fail_update "see above" "$out"; fi
  bash "$ROOT/deploy/install.sh" --verify || fail_update "install.sh --verify failed after the update" "$out"
  if [ "$rc" = 5 ]; then
    log_rec "result proxy-held-back from=$old to=$new"
    exit 5
  fi
  log_rec "result ok from=$old to=$new"
  say "updated $old -> $new. Migrations only go forward: the backup above is the way back (deploy/update.sh --rollback --out $out --identity FILE)."
}

fail_update() {
  log_rec "result failed ($1)"
  echo "update: FAILED: $1" >&2
  echo "update: Nothing was rolled back for you. The pre-update backup and commit are in $2/update.log. To go back (this loses data written after the update): deploy/update.sh --rollback --out $2 --identity <age private key file>" >&2
  exit 1
}

do_rollback() {
  local out="$1" identity="$2" sha_arg="$3" yes="$4"
  [ -n "$out" ] && [ -f "$out/update.log" ] || die "--out DIR with the update.log of the update is required"
  [ -n "$identity" ] && [ -r "$identity" ] || die "--identity FILE (the age PRIVATE key) is required every time; it is not stored on this server"
  command -v git >/dev/null || die "git is not installed"
  command -v docker >/dev/null || die "docker is not installed"
  LOG="$out/update.log"
  local rec file sum commit
  rec="$(grep -E '^[0-9]{8}T[0-9]{6}Z pre-update ' "$LOG" | tail -n 1 || true)"
  [ -n "$rec" ] || die "update.log has no pre-update record: nothing to roll back to"
  file="$(printf '%s\n' "$rec" | sed -n 's/.* file=\([^ ]*\).*/\1/p')"
  sum="$(printf '%s\n' "$rec" | sed -n 's/.* sha256=\([^ ]*\).*/\1/p')"
  commit="$(printf '%s\n' "$rec" | sed -n 's/.* commit=\([^ ]*\).*/\1/p')"
  [[ "$file" =~ $BACKUP_RE ]] || die "update.log names a backup file that is not a magnet backup name"
  [[ "$sum" =~ ^[0-9a-f]{64}$ ]] || die "update.log holds a malformed sha256"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || die "update.log holds a malformed commit"
  [ -f "$out/$file" ] || die "the backup $out/$file is gone"
  git -C "$ROOT" cat-file -e "$commit^{commit}" || die "commit $commit is not in this checkout"
  dirty && die "the git tree is not clean; nothing was changed"
  local use_sha="$sum" src="the sha256 recorded in update.log (protects against corruption only, which is enough for a backup made minutes ago on this host)"
  if [ -n "$sha_arg" ]; then
    [[ "$sha_arg" =~ ^[0-9a-fA-F]{64}$ ]] || die "--sha256 must be 64 hex digits"
    use_sha="$(printf '%s' "$sha_arg" | tr 'A-F' 'a-f')"
    src="the sha256 you gave"
  fi
  # Checked before anything is stopped, so a wrong hash or key leaves the running stack alone. restore.sh
  # checks both again, on its own private copy of the file.
  [ "$(sha_of "$out/$file")" = "$use_sha" ] || die "sha256 of $out/$file is not $use_sha. Nothing was changed."
  command -v age >/dev/null || die "age is not installed (Debian/Ubuntu: apt install age)"
  (age -d -i "$identity" "$out/$file" | tar -tf - >/dev/null) || die "cannot decrypt $out/$file with that identity. Nothing was changed."
  say "rolling back to commit $commit with $out/$file, checked against $src"
  echo "update: THIS LOSES EVERYTHING WRITTEN AFTER THE UPDATE: database rows, files, Vault changes, sign-ups. The stack is stopped and the volumes are replaced." >&2
  if [ "$yes" != 1 ]; then
    [ -t 0 ] || die "no terminal: give --yes to confirm the rollback"
    local answer
    read -r -p "update: type ROLLBACK to go on: " answer
    [ "$answer" = ROLLBACK ] || die "not confirmed; nothing was changed"
  fi
  log_rec "rollback-start commit=$commit file=$file"

  # Stop, check out the old code, restore with it, render the realm, start. The old restore.sh and the old
  # backup belong together, so the version check of a newer restore.sh passes by construction.
  say "stopping the stack"
  compose stop || die "docker compose stop failed; nothing else was changed"
  git -C "$ROOT" checkout --detach --quiet "$commit" || die "git checkout $commit failed (the stack is stopped)"
  bash "$ROOT/deploy/backup/restore.sh" --force --identity "$identity" --sha256 "$use_sha" "$out/$file" \
    || die "restore failed (the stack is stopped, the checkout is at $commit). See the restore message above; nothing was started."
  bash "$ROOT/deploy/install.sh" --render-realm || die "install.sh --render-realm failed after the restore (nothing was started)"
  local mode rc=0 up_rc=0
  mode="$(tag_state)"
  RUN_START="$(now_utc)"
  start_stack || up_rc=$?
  [ "$up_rc" != 11 ] || { log_rec "rollback failed step=pull"; die "docker compose pull failed; the data is restored but nothing is started"; }
  check_started "$up_rc" || rc=$?
  if [ "$rc" = 1 ]; then log_rec "rollback failed step=start"; die "the restored stack did not come up cleanly (see above)"; fi
  bash "$ROOT/deploy/install.sh" --verify || die "install.sh --verify failed after the rollback"
  log_rec "rollback done commit=$commit file=$file proxy-held-back=$([ "$rc" = 5 ] && echo 1 || echo 0)"
  say "rolled back to $commit (detached HEAD: 'git switch -' returns to the branch once you update again)."
  say "Take the age private key $identity off this server now. This script does not delete it: it may be the only copy."
  exit "$rc"
}

main() {
  local ref="" out="" skip_vm=0 build_ck=0 rollback=0 identity="" sha="" yes=0 keep="" legacy=0 max_age=""
  local -a backup_args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --ref) [ "$#" -ge 2 ] || die "--ref needs a value"; ref="$2"; shift 2 ;;
      --out) [ "$#" -ge 2 ] || die "--out needs a value"; out="$2"; shift 2 ;;
      --recipient) [ "$#" -ge 2 ] || die "--recipient needs a value"; backup_args+=(--recipient "$2"); shift 2 ;;
      --recipient-file) [ "$#" -ge 2 ] || die "--recipient-file needs a value"; backup_args+=(--recipient-file "$2"); shift 2 ;;
      --allow-legacy-recipient) legacy=1; shift ;;
      --skip-vm-image) skip_vm=1; shift ;;
      --light) LIGHT=1; shift ;;
      --keep)
        [ "$#" -ge 2 ] || die "--keep needs a value"
        [[ "$2" =~ ^[0-9]{1,6}$ ]] && [ "$((10#$2))" -ge 2 ] || die "--keep needs a whole number of at least 2 (the newest backup and the one before it are the way back)"
        keep="$((10#$2))"; shift 2 ;;
      --max-age-days)
        [ "$#" -ge 2 ] || die "--max-age-days needs a value"
        [[ "$2" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$2))" -ge 1 ] || die "--max-age-days needs a whole number of at least 1"
        max_age="$((10#$2))"; shift 2 ;;
      --build-from-checkout) build_ck=1; shift ;;
      --rollback) rollback=1; shift ;;
      --identity) [ "$#" -ge 2 ] || die "--identity needs a value"; identity="$2"; shift 2 ;;
      --sha256) [ "$#" -ge 2 ] || die "--sha256 needs a value"; sha="$2"; shift 2 ;;
      --yes) yes=1; shift ;;
      -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      *) die "unknown option '$1' (see --help)" ;;
    esac
  done
  [ "$LIGHT" != 1 ] || use_light
  if [ -n "$out" ] && command -v flock >/dev/null; then
    mkdir -p "$out"
    chmod 700 "$out"
    exec 9>"$out/.update.lock"
    flock -n 9 || die "another update or rollback is running (lock $out/.update.lock)"
  fi
  if [ "$rollback" = 1 ]; then
    [ -z "$ref" ] || die "--rollback and --ref cannot be combined"
    [ -z "$keep" ] || die "--keep is for an update (it rotates backups after the pre-update backup); a rollback deletes no backup"
    [ -z "$max_age" ] || die "--max-age-days is for an update (it expires backups after the pre-update backup); a rollback deletes no backup"
    [ "$legacy" = 0 ] || die "--allow-legacy-recipient is for an update (it is passed to backup.sh); a rollback decrypts and makes no backup"
    do_rollback "$out" "$identity" "$sha" "$yes"
  else
    [ -z "$identity" ] && [ -z "$sha" ] && [ "$yes" = 0 ] || die "--identity, --sha256 and --yes are for --rollback"
    do_update "$ref" "$out" "$skip_vm" "$build_ck" "$keep" "$legacy" "$max_age" "${backup_args[@]}"
  fi
}

# The script may be replaced by the update it applies: bash reads the file as it runs, so `exit` sits on
# the same line as the call and nothing after it is ever read.
main "$@"; exit $?
