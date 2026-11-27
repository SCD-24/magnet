#!/usr/bin/env bash
# Stop a Compose install made with deploy/install.sh, or remove everything it created (#1020, S7 design check
# items 21-25).
#
#   deploy/uninstall.sh --uninstall
#   deploy/uninstall.sh --purge --out /path/to/backups [--confirm-domain NAME] [--identity FILE]
#
# --uninstall   `docker compose down` with the installer's flags and WITHOUT -v. Containers and the network go.
#               It keeps .env, the TLS directory, deploy/rendered, .agent-vm-image and every volume, and prints
#               that list. Start again with the installer's command.
#
# --purge       deletes the data. It is a separate flag with three gates, in this order, and nothing is deleted
#               before all three passed:
#                 1. You type the MAGNET_DOMAIN of the install (read from .env). With no terminal it refuses,
#                    unless --confirm-domain NAME is the same name.
#                 2. A backup made in the last --max-backup-hours (default 24) must be in --out: the newest
#                    magnet-backup-<stamp>.tar.age by its name, non-empty, with a matching .sha256. Or give
#                    --no-backup, which says what is lost: vault-init-data holds the Vault unseal key, and
#                    without a backup every provider key stored in Vault is gone.
#                 3. `docker compose down` (no -v) must succeed.
#               Then it deletes by exact name the volumes `docker compose config --volumes` lists for this project
#               (<project>_<name>; project = COMPOSE_PROJECT_NAME or the directory name, as backup.sh does), and
#               only those that `docker volume ls` shows with exactly that name. No prune, no pattern. Then it
#               removes .env, the TLS directory (CA and signing keys), deploy/rendered, .agent-vm-image and any
#               .env.restore.* and .magnet-restore.* left over. It never touches the backups in --out and never
#               looks for the age private key: with --identity FILE it removes only that path, after a second
#               confirmation (type DELETE KEY; with no terminal, --confirm-delete-identity).
#               The checkout itself and the Docker images are not removed.
#
# Deleting is not scrubbing: on ext4, SSD and overlay storage `rm` and `docker volume rm` leave the data on the
# disk. A host that is returned or was compromised needs disk-level wiping or encryption, and the secrets must
# be rotated where they are issued (the script prints the list).
#
# Options:
#   --out DIR                   directory of the backups (read only here).
#   --max-backup-hours N        how old the newest backup may be, 1-720 (default 24).
#   --no-backup                 purge without a recent backup.
#   --confirm-domain NAME       the domain, for a run with no terminal.
#   --identity FILE             age private key file left over from a restore; removed after a second confirmation.
#   --confirm-delete-identity   the second confirmation, for a run with no terminal.
#   MAGNET_TLS_DIR              TLS directory. Read from .env, as Compose does (a different value in the shell is
#                               refused); default infra/tls/dev under the repository. --purge stops when it cannot tell.
#   COMPOSE_PROJECT_NAME        Compose project; default is the repository directory name.
set -euo pipefail
umask 077

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The installer's flags. Without production.env and proxy.yml the guards are dropped.
COMPOSE=(docker compose --env-file .env --env-file deploy/compose/production.env
  -f docker-compose.yml -f deploy/compose/proxy.yml)
# The volumes backup.sh requires; a derived list that lacks one of them is not this project's.
BASE_VOLUMES=(postgres18-data minio-data vault-data vault-init-data spire-server-data spire-agent-data
  computer-runtime-state computer-runtime-cold-tier)
IMAGE=${MAGNET_BACKUP_IMAGE:-alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf}
BACKUP_RE='^magnet-backup-([0-9]{8}T[0-9]{6}Z)\.tar\.age$'
DOMAIN_RE='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'

die() { echo "uninstall: $*" >&2; exit 1; }
say() { echo "uninstall: $*"; }
compose() { (cd "$ROOT" && "${COMPOSE[@]}" "$@"); }
sha_of() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

project=${COMPOSE_PROJECT_NAME:-$(basename "$ROOT" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')}
tls_dir=""
tls_err=""

# The TLS directory this install uses, the way Compose and restore.sh see it: MAGNET_TLS_DIR from .env (Compose reads
# it from there), else from the shell, else infra/tls/dev. A shell value that differs from the .env value is refused,
# as restore.sh does, because the script would delete a directory the stack does not use and leave the CA and
# signing keys behind. A value that cannot be read as one plain path (variable expansion, quotes left over, spaces,
# a comment, a '..' component, a '.' component after a directory name) is refused too. Sets tls_dir (absolute) and returns 0, or sets tls_err and returns 1.
abs_path() {
  local p="$1"
  case "$p" in /*) ;; *) p=$ROOT/$p ;; esac
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p=${p%/}; done
  printf '%s' "$p"
}
resolve_tls_dir() {
  local env_tls="" shell_tls=${MAGNET_TLS_DIR:-} cr
  cr=$(printf '\r')
  if [ -r "$ROOT/.env" ]; then
    # Compose also accepts spaces around the key and a ':' for '=' (MAGNET_TLS_DIR = /x, MAGNET_TLS_DIR: /x).
    env_tls="$(grep -E '^[[:space:]]*(export[[:space:]]+)?MAGNET_TLS_DIR[[:space:]]*[=:]' "$ROOT/.env" | tail -n 1 |
      sed -E 's/^[[:space:]]*(export[[:space:]]+)?MAGNET_TLS_DIR[[:space:]]*[=:][[:space:]]*//' || true)"
  fi
  env_tls=${env_tls%"$cr"}
  case "$env_tls" in
    \"*\") env_tls=${env_tls#\"}; env_tls=${env_tls%\"} ;;
    \'*\') env_tls=${env_tls#\'}; env_tls=${env_tls%\'} ;;
  esac
  if [ -n "$env_tls" ]; then
    if [[ "$env_tls" =~ [[:space:]\$\`\"\'\#\\] ]] || [[ "$env_tls" =~ (^|/)\.\.(/|$) ]]; then
      tls_err="MAGNET_TLS_DIR in .env ('$env_tls') is not one plain path (no variables, quotes, spaces, comments or '..'), so this script cannot tell which directory holds the CA and signing keys"
      return 1
    fi
    if [ -n "$shell_tls" ] && [ "$(abs_path "$shell_tls")" != "$(abs_path "$env_tls")" ]; then
      tls_err="MAGNET_TLS_DIR is '$shell_tls' in this shell but '$env_tls' in .env; Compose reads the .env. Unset MAGNET_TLS_DIR (the .env value is used) or export the same value"
      return 1
    fi
    tls_dir=$env_tls
  else
    tls_dir=${shell_tls:-infra/tls/dev}
  fi
  # "link/." and "link/./x" name the directory behind a symbolic link, so the symlink test below would not see the
  # link. rm refuses to remove ".", so nothing would be deleted, but the result must be this refusal and not a
  # half-done purge (infosec note on #1111). A leading "./" and a bare "/." (refused as the root) are not matched.
  if [[ "$tls_dir" =~ [^/]/+\.(/|$) ]]; then
    tls_err="MAGNET_TLS_DIR ('$tls_dir') has a '.' component after a directory name, so this script cannot tell whether it is a symbolic link; write the plain path"
    return 1
  fi
  # Absolute, without trailing slashes: "link/" would make the symlink test below look through the link.
  tls_dir="$(abs_path "$tls_dir")"
}

# A path that holds data this script deletes must not be the root, the home directory, the checkout or a
# parent of it, whatever MAGNET_TLS_DIR says.
safe_to_delete_dir() {
  local p="$1" real root_real home_real
  [ -n "$p" ] || return 1
  real="$(cd "$p" 2>/dev/null && pwd -P)" || return 0 # not there: nothing to delete
  root_real="$(cd "$ROOT" && pwd -P)"
  home_real="$(cd "${HOME:-/}" 2>/dev/null && pwd -P || echo /)"
  [ "$real" != / ] && [ "$real" != "$home_real" ] && [ "$real" != "$root_real" ] || return 1
  case "$root_real/" in "$real"/*) return 1 ;; esac
  return 0
}

# Remove a directory tree, also when a container created files in it as root: then the pinned helper image
# empties it (the same way restore.sh does) and the directory itself goes.
remove_tree() {
  local p="$1"
  [ -e "$p" ] || [ -L "$p" ] || return 0
  rm -rf -- "$p" 2>/dev/null || true
  if [ -e "$p" ]; then
    if [ -d "$p" ] && docker run --rm -v "$p:/purge" "$IMAGE" find /purge -mindepth 1 -delete >/dev/null 2>&1; then
      rm -rf -- "$p" 2>/dev/null || true
    fi
  fi
  if [ -e "$p" ]; then
    echo "uninstall: COULD NOT REMOVE $p: remove it yourself (it may be owned by root)" >&2
    return 1
  fi
  say "removed $p"
}

# The newest backup of $1 (a directory) by the timestamp in its name, as "path". Empty when there is none.
newest_backup() {
  local d="$1" f n best="" best_stamp=""
  while IFS= read -r -d '' f; do
    n="$(basename -- "$f")"
    [[ "$n" =~ $BACKUP_RE ]] || continue
    if [ -z "$best" ] || [[ "${BASH_REMATCH[1]}" > "$best_stamp" ]]; then best="$f"; best_stamp="${BASH_REMATCH[1]}"; fi
  done < <(find "$d" -maxdepth 1 -type f -name 'magnet-backup-*.tar.age' -print0 2>/dev/null)
  printf '%s' "$best"
}

# Succeeds when OUT holds a complete backup younger than $2 hours; prints its path and sha256.
check_recent_backup() {
  local out="$1" hours="$2" f n stamp iso then now sum want
  [ -d "$out" ] || die "--out $out is not a directory; give the directory of your backups, or --no-backup. Nothing was changed."
  f="$(newest_backup "$out")"
  [ -n "$f" ] || die "no magnet-backup-<stamp>.tar.age in $out. Make one first (deploy/backup/backup.sh), or give --no-backup. Nothing was changed."
  n="$(basename -- "$f")"
  [[ "$n" =~ $BACKUP_RE ]]
  stamp="${BASH_REMATCH[1]}"
  iso="${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z"
  then="$(date -u -d "$iso" +%s 2>/dev/null)" || die "cannot read the time in $n"
  now="$(date -u +%s)"
  [ "$then" -le "$now" ] || die "the newest backup $n is dated in the future; nothing was changed"
  [ $((now - then)) -le $((hours * 3600)) ] || die "the newest backup is $n, older than $hours hours. Make a new one (deploy/backup/backup.sh), or give --no-backup. Nothing was changed."
  [ -s "$f" ] || die "$f is empty; nothing was changed"
  [ -s "$f.sha256" ] || die "$f.sha256 is missing or empty: the backup is not complete; nothing was changed"
  sum="$(sha_of "$f")"
  want="$(awk 'NR == 1 { print $1; exit }' "$f.sha256")"
  [ "$sum" = "$want" ] || die "the sha256 of $f does not match $f.sha256; the backup is damaged. Nothing was changed."
  say "backup: $f"
  say "backup sha256: $sum"
}

do_uninstall() {
  [ -f "$ROOT/.env" ] || die "no $ROOT/.env: this is not an install made by deploy/install.sh"
  command -v docker >/dev/null || die "docker is not installed"
  say "stopping the stack (docker compose down, without -v)"
  compose down
  resolve_tls_dir || tls_dir="(not determined: $tls_err)"
  cat <<EOF
uninstall: stopped. These are kept:
  - every volume of project '$project' (Postgres, Vault and its unseal key, MinIO, SPIRE, the proxy's certificates, ...)
  - $ROOT/.env (every secret of this install)
  - the TLS directory $tls_dir (CA and signing keys), deploy/rendered and .agent-vm-image
Start it again with the installer's command (see deploy/backup/README.md). To delete the data: deploy/uninstall.sh --purge.
EOF
}

confirm_domain() {
  local domain="$1" given="$2" answer
  if [ -n "$given" ]; then
    [ "$given" = "$domain" ] || die "--confirm-domain '$given' is not the MAGNET_DOMAIN of this install. Nothing was changed."
    return 0
  fi
  [ -t 0 ] || die "no terminal: --purge needs you to type the domain; give --confirm-domain $domain to confirm without one. Nothing was changed."
  read -r -p "uninstall: type the domain of this install ($domain) to delete everything: " answer
  [ "$answer" = "$domain" ] || die "not confirmed. Nothing was changed."
}

confirm_identity() {
  local ok="$1" answer
  [ "$ok" = 1 ] && return 0
  [ -t 0 ] || die "no terminal: removing the identity file needs --confirm-delete-identity. Nothing was changed."
  read -r -p "uninstall: type DELETE KEY to remove the age key file as well: " answer
  [ "$answer" = "DELETE KEY" ] || die "not confirmed. Nothing was changed."
}

do_purge() {
  local out="$1" hours="$2" no_backup="$3" given="$4" identity="$5" ident_ok="$6"
  [ -f "$ROOT/.env" ] || die "no $ROOT/.env: this is not an install made by deploy/install.sh. Nothing was changed."
  command -v docker >/dev/null || die "docker is not installed"
  local domain
  domain="$(grep -E '^MAGNET_DOMAIN=' "$ROOT/.env" | tail -n 1 | cut -d= -f2- || true)"
  [[ "$domain" =~ $DOMAIN_RE ]] || die "MAGNET_DOMAIN in .env is empty or not a plain domain; nothing was changed"
  resolve_tls_dir || die "$tls_err. Nothing was changed."
  safe_to_delete_dir "$tls_dir" || die "MAGNET_TLS_DIR ($tls_dir) is the root, the home directory or the checkout (or contains it): refusing to delete it. Nothing was changed."
  # A symlink would lose only the link (rm does not follow it) and keep the CA and signing keys it points to; a
  # missing directory means the path is not where this install keeps them. Neither may end in "purged" (infosec L1).
  [ ! -L "$tls_dir" ] || die "MAGNET_TLS_DIR ($tls_dir) is a symbolic link: deleting it would leave the CA and signing keys it points to on disk. Point MAGNET_TLS_DIR in .env at the real directory, or remove the keys yourself. Nothing was changed."
  [ -d "$tls_dir" ] || die "MAGNET_TLS_DIR ($tls_dir) does not exist or is not a directory, so this script cannot tell where the CA and signing keys are. Fix MAGNET_TLS_DIR in .env, or remove the keys yourself. If the install has no TLS directory yet, mkdir the path and rerun. Nothing was changed."
  if [ -n "$identity" ]; then
    [ -f "$identity" ] && [ ! -L "$identity" ] || die "--identity $identity is not a regular file. Nothing was changed."
  fi

  cat >&2 <<EOF
uninstall: --purge DELETES this install's data: the Postgres, MinIO, Vault, SPIRE and proxy volumes, .env, the TLS
uninstall: directory with the CA and signing keys, deploy/rendered and .agent-vm-image.
uninstall: vault-init-data holds the Vault unseal key. Without a backup, every provider API key stored in Vault is gone
uninstall: for good, and so is the only copy of TEMPORAL_PAYLOAD_KEY (it is in .env).
EOF
  confirm_domain "$domain" "$given"
  if [ "$no_backup" = 1 ]; then
    echo "uninstall: --no-backup: NO backup is required. Everything above is lost." >&2
  else
    check_recent_backup "$out" "$hours"
  fi
  [ -z "$identity" ] || confirm_identity "$ident_ok"

  # Names first, while .env still exists. `config --volumes` prints names only; its errors are not shown (they
  # can quote the environment).
  local listed v name
  listed="$(compose config --volumes 2>/dev/null)" || die "docker compose could not list the volumes of this project (is .env complete?). Nothing was deleted."
  for v in "${BASE_VOLUMES[@]}"; do
    grep -Fxq -- "$v" <<<"$listed" || die "the volume list lacks '$v': this is not the Compose project of this install. Nothing was deleted."
  done
  local -a names=()
  while IFS= read -r v; do
    [[ "$v" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "unexpected volume name in the list; nothing was deleted"
    names+=("${project}_${v}")
  done <<<"$listed"

  say "stopping the stack (docker compose down, without -v)"
  compose down || die "docker compose down failed; nothing was deleted"

  local existing failed=0
  existing="$(docker volume ls -q)" || die "docker volume ls failed; nothing was deleted"
  for name in "${names[@]}"; do
    if grep -Fxq -- "$name" <<<"$existing"; then
      if docker volume rm -- "$name" >/dev/null; then say "removed volume $name"; else echo "uninstall: could not remove volume $name (in use?)" >&2; failed=1; fi
    else
      say "no volume $name (already gone)"
    fi
  done

  if rm -f -- "$ROOT/.env"; then
    say "removed $ROOT/.env"
  else
    echo "uninstall: COULD NOT REMOVE $ROOT/.env: remove it yourself" >&2
    failed=1
  fi
  remove_tree "$tls_dir" || failed=1
  remove_tree "$ROOT/deploy/rendered" || failed=1
  remove_tree "$ROOT/.agent-vm-image" || failed=1
  local f d
  while IFS= read -r -d '' f; do rm -f -- "$f" && say "removed $f"; done \
    < <(find "$ROOT" -maxdepth 1 -type f -name '.env.restore.*' -print0)
  for d in "$ROOT" ${out:+"$out"}; do
    [ -d "$d" ] || continue
    while IFS= read -r -d '' f; do remove_tree "$f" || failed=1; done \
      < <(find "$d" -maxdepth 1 -type d -name '.magnet-restore.*' -print0)
  done
  if [ -n "$identity" ]; then
    rm -f -- "$identity" && say "removed the age key file $identity"
  fi

  local verdict="purged ${project}"
  [ "$failed" = 0 ] || verdict="did NOT finish purging ${project} (see the errors above; what is listed there is still on disk)"
  cat <<EOF
uninstall: ${verdict}. Be clear about what that means:
  - Deleting is not scrubbing. On ext4, SSD and overlay storage, rm and docker volume rm leave the data on the disk,
    and shred is not reliable there. Whatever was in these files may be recoverable. A host that is returned, sold or was
    compromised needs disk-level wiping or full-disk encryption.
  - Rotate where each was issued: the provider API keys that were stored in Vault, the OAuth client secrets, and the
    Let's Encrypt account key (it was in the proxy-data volume).
EOF
  if [ "$no_backup" = 1 ]; then
    echo "  - You chose no backup: the Vault contents and TEMPORAL_PAYLOAD_KEY are gone."
  else
    echo "  - Your backups in ${out} were not touched. Each one holds every secret of the install: they are your way back,"
    echo "    and they must be deleted too when you are done with the install, on every copy off this server."
  fi
  if [ -z "$identity" ]; then
    echo "  - This script did not look for the age private key. It should already be off this server."
  fi
  echo "  - The checkout $ROOT and the Docker images are still there."
  [ "$failed" = 0 ] || die "some parts could not be removed (see above)"
}

main() {
  local mode="" out="" hours=24 no_backup=0 given="" identity="" ident_ok=0
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --uninstall | --purge)
        [ -z "$mode" ] || [ "$mode" = "$1" ] || die "give --uninstall or --purge, not both"
        mode="$1"; shift ;;
      --out) [ "$#" -ge 2 ] || die "--out needs a value"; out="$2"; shift 2 ;;
      --max-backup-hours) [ "$#" -ge 2 ] || die "--max-backup-hours needs a value"; hours="$2"; shift 2 ;;
      --no-backup) no_backup=1; shift ;;
      --confirm-domain) [ "$#" -ge 2 ] || die "--confirm-domain needs a value"; given="$2"; shift 2 ;;
      --identity) [ "$#" -ge 2 ] || die "--identity needs a value"; identity="$2"; shift 2 ;;
      --confirm-delete-identity) ident_ok=1; shift ;;
      -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      *) die "unknown option '$1' (see --help)" ;;
    esac
  done
  [[ "$hours" =~ ^[0-9]+$ ]] && [ "$hours" -ge 1 ] && [ "$hours" -le 720 ] || die "--max-backup-hours must be 1-720"
  case "$mode" in
    --uninstall)
      [ -z "$out$given$identity" ] && [ "$no_backup" = 0 ] && [ "$ident_ok" = 0 ] || die "--out, --no-backup, --confirm-domain and --identity are for --purge"
      do_uninstall ;;
    --purge)
      [ "$no_backup" = 1 ] || [ -n "$out" ] || die "--purge needs --out DIR (where your backups are) or --no-backup"
      do_purge "$out" "$hours" "$no_backup" "$given" "$identity" "$ident_ok" ;;
    *) die "give --uninstall (stop, keep the data) or --purge (delete the data); see --help" ;;
  esac
}

main "$@"; exit $?
