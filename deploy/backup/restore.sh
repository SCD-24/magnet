#!/usr/bin/env bash
# Restore an encrypted backup written by deploy/backup/backup.sh (#1020).
#
#   deploy/backup/restore.sh --identity /path/to/age-key.txt --sha256 <hash> /path/to/magnet-backup-<stamp>.tar.age
#
# The backup is decrypted into pipes and unpacked straight into the volumes: no plaintext copy of the
# archive is written to disk. Run it on a stopped stack. It refuses to write into a volume that already
# holds data, so a restore on a running install cannot half-overwrite it; use --force to replace the data.
#
# age gives confidentiality, not authenticity: anyone who knows the public key can make a valid
# backup. So restore (1) checks the sha256 of the file against a value you recorded when the backup was
# made and kept OFF this server, (2) reads the archive from a private copy, so it cannot change after the
# check, (3) refuses the whole archive unless every member is a regular file or directory under
# volumes/<known volume>, files/tls, files/VERSION, files/repo/.env or files/repo/.agent-vm-image (no links, no absolute
# or '..' paths, nothing else), and (4) only ever mounts the volumes, the TLS directory and
# .agent-vm-image into the container, never the repository checkout. .env is written by this script.
# files/VERSION (the backup's commit, newest migration and format number) is only read, never written.
#
# Direction: migrations only go forward, so restoring a database newer than the code is refused. The
# restore stops, with nothing changed, if the newest migration named in files/VERSION is not a file in
# this checkout's db/migrations, or the backup format is newer than this script knows. --force does not
# override it: check out the release the backup was made on (or a newer one) and run restore again. A
# backup made before the marker existed has no files/VERSION: it is restored, with a warning.
#
# Options:
#   --identity FILE     age private key (or ssh private key) that matches the backup recipient. Required.
#                       Keep this file off the server in normal use; copy it here only for the restore.
#   --sha256 HEX        sha256 of the backup file, as recorded when it was made (backup.sh prints it and
#                       writes <file>.sha256). Required unless --sha256-file or --skip-checksum is given.
#   --sha256-file FILE  a file whose first word is that sha256 (a sha256sum output line works). A file
#                       stored next to the backup protects against corruption only, not against whoever
#                       can write the backup: keep your own copy of the hash elsewhere and use --sha256.
#   --skip-checksum     restore without checking the hash. Only for a file you made and kept yourself.
#   --force             replace data in volumes, .env, .agent-vm-image and the TLS directory that are not empty. A light
#                       backup has no minio-data or computer volumes: if this host has them, they count as not empty
#                       and --force empties them.
#   COMPOSE_PROJECT_NAME, MAGNET_BACKUP_IMAGE: as in backup.sh.
#   MAGNET_TLS_DIR     the TLS directory is the one the restored .env names (Compose reads it from there; default
#                      infra/tls/dev). If you export MAGNET_TLS_DIR too, it must name the same directory, or
#                      restore refuses before it changes anything. Unset it to use the .env value. A value from the
#                      .env is refused when it is '/', has a '..' component or is not inside the checkout (the
#                      backup is not trusted to point --force at another directory), is .git or inside it, or holds files
#                      that git tracks; to use a directory outside the checkout, export MAGNET_TLS_DIR with that same
#                      value. A '..' that is left after resolving is refused for a shell value too. The resolved
#                      directory is printed.
#   MAGNET_ERASURE_LEDGER   the host-side ledger of completed account erasures (#179, D4); default
#                           /var/lib/magnet/erasure-ledger. It is NOT in any backup, so it knows erasures made after the
#                           backup. One entry per line: `YYYYMMDDTHHMMSSZ <64 hex sha256 of the erased subject> [request id]`;
#                           blank lines and `#` comments are allowed. A malformed ledger stops the restore before anything is
#                           changed. A ledger that is a symlink, is group- or world-writable, or is owned by neither root nor the
#                           user running this script is refused. Every entry must be re-applied with
#                           deploy/backup/reapply-erasures.sh after a restore; until the marker is deleted, the proxy stays
#                           down (only the proxy: no other service is held back, so re-apply the erasures before
#                           starting the stack, with only the data stores running): this script writes deploy/rendered/erasure-pending before it changes any volume and
#                           the `erasure-guard` one-shot refuses to start the proxy while that file exists. No ledger
#                           file, or an empty MAGNET_ERASURE_LEDGER: a warning, nothing new is held back, and an
#                           existing marker is kept (it is removed only when a ledger was read and has no entries).
#   MAGNET_RESTORE_TMPDIR   where the private (still encrypted) copy of the backup goes; default is the
#                           directory of the backup file. It needs room for one more copy of the file.
set -euo pipefail
umask 077

die() { echo "restore: $*" >&2; exit 1; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
IMAGE=${MAGNET_BACKUP_IMAGE:-alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf}
FORMAT=1
VOLUMES=(postgres18-data vault-data vault-init-data spire-server-data spire-agent-data)
LIGHT_VOLUMES=(minio-data computer-runtime-state computer-runtime-cold-tier)
OPTIONAL_VOLUMES=(proxy-data)
identity=
force=0
file=
sha256=
skip_checksum=0
while [ $# -gt 0 ]; do
  case "$1" in
    --identity) [ $# -ge 2 ] || die "--identity needs a value"; identity=$2; shift 2 ;;
    --sha256) [ $# -ge 2 ] || die "--sha256 needs a value"; sha256=$2; shift 2 ;;
    --sha256-file)
      [ $# -ge 2 ] || die "--sha256-file needs a value"
      [ -r "$2" ] || die "cannot read $2"
      sha256=$(awk 'NR == 1 { print $1; exit }' "$2")
      shift 2 ;;
    --skip-checksum) skip_checksum=1; shift ;;
    --force) force=1; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$file" ] || die "one backup file only"; file=$1; shift ;;
  esac
done
[ -n "$file" ] && [ -r "$file" ] || die "give the backup file to restore"
[ -n "$identity" ] && [ -r "$identity" ] || die "--identity FILE (the age private key) is required"
if [ "$skip_checksum" -eq 1 ]; then
  [ -z "$sha256" ] || die "--skip-checksum and a checksum cannot be combined"
else
  [ -n "$sha256" ] || die "the sha256 of the backup is required (--sha256 HEX, or --sha256-file FILE); --skip-checksum only for a file you made and kept yourself"
  [[ "$sha256" =~ ^[0-9a-fA-F]{64}$ ]] || die "the sha256 must be 64 hex digits"
  sha256=$(printf '%s' "$sha256" | tr 'A-F' 'a-f')
fi
command -v age > /dev/null || die "age is not installed (Debian/Ubuntu: apt install age)"
command -v docker > /dev/null || die "docker is not installed"

ledger=${MAGNET_ERASURE_LEDGER-/var/lib/magnet/erasure-ledger}
ledger_entries=
ledger_read=0
if [ -z "$ledger" ]; then
  echo "restore: WARNING: MAGNET_ERASURE_LEDGER is empty, so erasures completed after this backup cannot be re-applied. Erase those accounts again before the service takes traffic." >&2
elif [ -L "$ledger" ] || { [ -e "$ledger" ] && [ ! -f "$ledger" ]; }; then
  die "the erasure ledger $ledger is not a regular file. Nothing was changed."
elif [ -f "$ledger" ]; then
  [ -r "$ledger" ] || die "cannot read the erasure ledger $ledger. Nothing was changed."
  lstat=$(stat -c '%u %a' "$ledger" 2> /dev/null || stat -f '%u %Lp' "$ledger" 2> /dev/null) || die "cannot stat the erasure ledger $ledger. Nothing was changed."
  lowner=${lstat%% *}
  lmode=${lstat##* }
  { [ "$lowner" = 0 ] || [ "$lowner" = "$(id -u)" ]; } || die "the erasure ledger $ledger is owned by uid $lowner, not root or the user running this script. Nothing was changed."
  [[ "$lmode" =~ ^[0-7]{3,4}$ ]] && [ $((8#$lmode & 8#022)) -eq 0 ] || die "the erasure ledger $ledger has mode $lmode: it must not be group- or world-writable (chmod 600). Nothing was changed."
  ledger_entries=$(grep -Ev '^[[:space:]]*(#.*)?$' "$ledger" || true)
  ledger_read=1
  if [ -n "$ledger_entries" ]; then
    bad=$(printf '%s\n' "$ledger_entries" | grep -Evc '^[0-9]{8}T[0-9]{6}Z [0-9a-f]{64}( [0-9A-Za-z-]{1,64})?$' || true)
    [ "$bad" -eq 0 ] || die "the erasure ledger $ledger has $bad malformed line(s) (expected: YYYYMMDDTHHMMSSZ <64 hex sha256> [request id]). Nothing was changed."
  fi
else
  echo "restore: WARNING: no erasure ledger at $ledger, so erasures completed after this backup cannot be re-applied. If any account was erased since, erase it again before the service takes traffic (deploy/backup/README.md, \"Erasures and restore\")." >&2
fi

compose_project() {
  local p=${COMPOSE_PROJECT_NAME:-} f=$1 q="" d
  if [ -f "$f" ]; then
    q=$({ grep -E '^[[:space:]]*(export[[:space:]]+)?COMPOSE_PROJECT_NAME[[:space:]]*[=:]' "$f" || true; } | tail -n 1 | sed -E 's/^[^=:]*[=:][[:space:]]*//; s/[[:space:]]*(#.*)?$//; s/^"(.*)"$/\1/; s/^'"'"'(.*)'"'"'$/\1/')
  fi
  if [ -n "$p" ] && [ -n "$q" ] && [ "$p" != "$q" ]; then
    die "COMPOSE_PROJECT_NAME is '$p' in the environment but '$q' in the .env of this $2, and Compose would use the environment value, so this could act on the volumes of another install. Run 'unset COMPOSE_PROJECT_NAME' or make both the same. Nothing was changed."
  fi
  if [ -n "$p" ] && [ -z "$q" ]; then
    d=$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
    [ "$p" = "$d" ] || echo "restore: warning: COMPOSE_PROJECT_NAME is '$p' in the environment and the .env of this $2 sets none, so Compose uses '$p' and not the directory-name default '$d'. If '$p' is left over from another install, this acts on the volumes of that install: run 'unset COMPOSE_PROJECT_NAME' to use '$d'." >&2
  fi
  [ -n "$p" ] || p=$q
  [ -n "$p" ] || p=$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
  printf '%s' "$p"
}
check_stopped() {
  local name=$1
  [[ "$name" =~ ^[a-z0-9][a-z0-9_-]*$ ]] || die "the Compose project name '$name' (COMPOSE_PROJECT_NAME or a .env) is not a plain name (lowercase letters, digits, - and _). Nothing was changed."
  running=$(cd "$root" && docker compose -p "$name" ps --status running -q)
  [ -z "$running" ] || die "the stack is running; stop it first (docker compose -p $name stop)"
}
project=$(compose_project "$root/.env" checkout)
check_stopped "$project"

tmp=$(mktemp -d "${MAGNET_RESTORE_TMPDIR:-$(dirname "$file")}/.magnet-restore.XXXXXX")
envtmp=
cleanup() { rm -rf "$tmp"; if [ -n "$envtmp" ]; then rm -f "$envtmp"; fi; }
trap cleanup EXIT
snap=$tmp/backup.tar.age
cp -- "$file" "$snap"

if command -v sha256sum > /dev/null; then
  actual=$(sha256sum "$snap" | cut -d' ' -f1)
else
  actual=$(shasum -a 256 "$snap" | cut -d' ' -f1)
fi
if [ "$skip_checksum" -eq 1 ]; then
  echo "restore: WARNING: checksum not verified (sha256 of this file is $actual)" >&2
elif [ "$actual" != "$sha256" ]; then
  die "sha256 mismatch: expected $sha256, the file is $actual. Nothing was changed."
fi

types=$(age -d -i "$identity" "$snap" | tar -tvf -) || die "cannot decrypt or read $file with that identity"
names=$(age -d -i "$identity" "$snap" | tar -tf -) || die "cannot decrypt or read $file with that identity"
[ -n "$names" ] || die "the archive is empty"

has_match() {
  local text=$1 count
  shift
  count=$(printf '%s\n' "$text" | { grep -c "$@" || [ $? -eq 1 ]; }) || die "a check of the archive or of the volume list failed to run. No data was restored."
  [ "$count" -gt 0 ]
}
if has_match "$types" -e '^[^-d]' -e ' -> ' -e ' link to '; then
  die "refusing the archive: it holds links, devices or other special members. Nothing was changed."
fi
vol_alt=$(IFS='|'; printf '%s' "${VOLUMES[*]} ${LIGHT_VOLUMES[*]} ${OPTIONAL_VOLUMES[*]}" | tr ' ' '|')
allowed="^(volumes|volumes/($vol_alt)(/.*)?|files/tls(/.*)?|files/VERSION|files/repo/\\.env|files/repo/\\.agent-vm-image(/.*)?)\$"
dotdot='(^|/)\.\.(/|$)'
while IFS= read -r name; do
  name=${name%/}
  if [[ "$name" == /* ]] || [[ "$name" =~ $dotdot ]] || ! [[ "$name" =~ $allowed ]]; then
    die "refusing the archive: unexpected member '$name' (only volumes/<volume>, files/tls, files/VERSION, files/repo/.env and files/repo/.agent-vm-image are restored). Nothing was changed."
  fi
done <<< "$names"
[ "$(printf '%s\n' "$names" | grep -cx 'files/repo/\.env')" -eq 1 ] || die "the archive must hold exactly one .env; it was not made by backup.sh. Nothing was changed."
has_match "$names" -E '^volumes/' || die "the archive has no volumes; it was not made by backup.sh. Nothing was changed."
has_match "$names" -E '^files/tls(/|$)' || die "the archive has no TLS directory; it was not made by backup.sh. Nothing was changed."
members=(volumes files/tls)

# files/VERSION: refuse a backup that is newer than this checkout, before anything is touched. It is read
# from the archive like .env (tar -O to stdout, capped at 4 KiB) and never written to disk or the repo.
# A directory entry (files/VERSION/) counts too: it would pass the allow-list below, skip the check and leave no marker.
[ "$(printf '%s\n' "$names" | grep -Ecx 'files/VERSION/?')" -le 1 ] || die "the archive holds more than one files/VERSION. Nothing was changed."
if has_match "$names" -Ex 'files/VERSION/?'; then
  marker=$(age -d -i "$identity" "$snap" | docker run --rm -i "$IMAGE" tar -xOf - files/VERSION | head -c 4096) || die "cannot read files/VERSION from the archive. Nothing was changed."
  marker_get() { printf '%s\n' "$marker" | sed -n "s/^$1=//p" | head -n 1; }
  b_format=$(marker_get magnet-backup-format)
  b_migration=$(marker_get newest-migration)
  b_commit=$(marker_get commit)
  [[ "$b_format" =~ ^[0-9]{1,6}$ ]] || die "files/VERSION has no valid backup format number. Nothing was changed."
  [[ "$b_migration" =~ ^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$ ]] || die "files/VERSION has no valid newest migration name. Nothing was changed."
  [[ "$b_commit" =~ ^([0-9a-f]{40}|unknown)$ ]] || b_commit='(not a commit id)'
  # 10# keeps a leading zero from being read as octal.
  if [ $((10#$b_format)) -gt "$FORMAT" ]; then
    die "this backup has format $b_format, this restore.sh knows format $FORMAT: use the restore.sh of the release that made it, or a newer one. Nothing was changed."
  fi
  if [ ! -f "$root/db/migrations/$b_migration" ]; then
    die "this backup was made by a newer release than this checkout (commit $b_commit): its newest migration $b_migration is not in $root/db/migrations. Migrations only go forward, so the old code would run on a database it does not know. Check out that release (or a newer one) and restore again; --force does not override this. Nothing was changed."
  fi
else
  echo "restore: WARNING: this backup has no files/VERSION (made before the version marker). It cannot be checked against this checkout: make sure this checkout is the release that made the backup, or a newer one. Migrations only go forward." >&2
fi
has_vm=0
if has_match "$names" -E '^files/repo/\.agent-vm-image(/|$)'; then
  has_vm=1
  members+=(files/repo/.agent-vm-image)
fi

# .env is the one file that lands in the repository. The container has no mount for it: tar writes it to
# stdout (-O) and this script saves it to a temporary file next to .env, moved into place at the end.
envtmp=$(mktemp "$root/.env.restore.XXXXXX")
age -d -i "$identity" "$snap" | docker run --rm -i "$IMAGE" tar -xOf - files/repo/.env > "$envtmp"
[ -s "$envtmp" ] || die "the .env in the archive is empty or not a file. Nothing was changed."
project=$(compose_project "$envtmp" archive)
check_stopped "$project"

# The TLS directory (#1020, R2). Compose reads MAGNET_TLS_DIR from .env, so the TLS files must land where the
# restored .env points, not where this shell happens to point. An exported MAGNET_TLS_DIR is accepted only when
# it names the same directory as the restored .env (or the .env sets none); a different one is refused, because
# the files would be restored where Compose does not look. No .env value and no export: infra/tls/dev.
tls_norm() {
  local d=$1
  case "$d" in /*) ;; *) d=$root/$d ;; esac
  d=$(printf '%s' "$d" | sed -e 's#/\./#/#g' -e 's#//*#/#g')
  while [ "${#d}" -gt 1 ] && [ "${d%/}" != "$d" ]; do d=${d%/}; done
  printf '%s' "$d"
}
# Compose also accepts spaces around the key and a ':' for '=' (MAGNET_TLS_DIR = /x, MAGNET_TLS_DIR: /x, export ...),
# and uninstall.sh reads them the same way; reading only 'KEY=value' would restore the keys to the default directory.
env_tls=$(grep -E '^[[:space:]]*(export[[:space:]]+)?MAGNET_TLS_DIR[[:space:]]*[=:]' "$envtmp" | tail -n 1 |
  sed -E 's/^[[:space:]]*(export[[:space:]]+)?MAGNET_TLS_DIR[[:space:]]*[=:][[:space:]]*//' || true)
cr=$(printf '\r')
env_tls=${env_tls%"$cr"}
case "$env_tls" in
  \"*\") env_tls=${env_tls#\"}; env_tls=${env_tls%\"} ;;
  \'*\') env_tls=${env_tls#\'}; env_tls=${env_tls%\'} ;;
esac
shell_tls=${MAGNET_TLS_DIR:-}
if [ -n "$env_tls" ]; then
  if [ -n "$shell_tls" ] && [ "$(tls_norm "$shell_tls")" != "$(tls_norm "$env_tls")" ]; then
    die "MAGNET_TLS_DIR is '$shell_tls' in this shell but '$env_tls' in the .env of the backup; Compose reads the .env, so the TLS files would land where it does not look. Unset MAGNET_TLS_DIR (the .env value is used) or export the same value. Nothing was changed."
  fi
  tls_dir=$env_tls
else
  tls_dir=${shell_tls:-infra/tls/dev}
fi
tls_dir=$(tls_norm "$tls_dir")
# Resolve symlinks and '.' of a directory that exists, so '/' cannot hide behind a link or '/.'.
# The directory may not exist yet (mkdir -p creates it below), so the nearest existing parent is resolved.
tls_resolve() {
  local d=$1 rest=
  while [ ! -d "$d" ] && [ "$d" != / ]; do rest=/$(basename "$d")$rest; d=$(dirname "$d"); done
  printf '%s' "$(cd "$d" && pwd -P)$rest" | sed -e 's#^//*#/#'
}
tls_dir=$(tls_resolve "$tls_dir")
while [ "${#tls_dir}" -gt 1 ] && [ "${tls_dir%/}" != "$tls_dir" ]; do tls_dir=${tls_dir%/}; done
root_real=$(cd "$root" && pwd -P)
# A '..' that is still there after resolving (it follows a directory that does not exist yet, as in /nx/..) would
# make mkdir -p and the mount point at the parent: refuse it, for a shell value as well as a .env value (#1020 I5).
[[ "$tls_dir" =~ (^|/)\.\.(/|$) ]] && die "MAGNET_TLS_DIR '${env_tls:-$shell_tls}' (resolved to '$tls_dir') is refused: it has a '..' component. Nothing was changed."

# The .env comes from the backup, which anyone with the public key can make (see above), and --force empties
# the TLS directory. So a value from the .env is refused when it is the filesystem root, has a '..' component
# or does not resolve to a directory inside the checkout (the checkout itself is refused too). A directory
# outside the checkout is accepted only when this shell exports the same value: that is the operator saying
# so, not the backup. A shell value alone is the operator's own and is only checked for '/'.
tls_refuse() {
  die "MAGNET_TLS_DIR '$1' (resolved to '$tls_dir') is refused: $2. Nothing was changed."
}
[ "$tls_dir" != / ] || tls_refuse "${env_tls:-$shell_tls}" "it is the filesystem root"
if [ -n "$env_tls" ]; then
  [[ "$env_tls" =~ (^|/)\.\.(/|$) ]] && tls_refuse "$env_tls" "it has a '..' component"
  tls_inside=0
  case "$tls_dir" in
    "$root_real"/*) tls_inside=1 ;;
    *)
      [ -n "$shell_tls" ] ||
        tls_refuse "$env_tls" "it is not inside the checkout $root_real; if it is right, export MAGNET_TLS_DIR=$env_tls and run again"
      ;;
  esac
  # Inside the checkout is still not safe: --force empties the directory, so a forged .env must not aim it at
  # .git (hooks) or at code (#1020 I4). Refused: .git and anything under it, and any directory with a file
  # that git tracks (needs git; a checkout without .git has nothing tracked to protect). Both checks are only for a
  # directory inside the checkout: outside it nothing is tracked, and git ls-files exits 128 for such a path.
  # The .git test is on the lower-cased path, so a case-insensitive file system (macOS, Windows) cannot reach .git
  # as .GIT (#1020).
  if [ "$tls_inside" -eq 1 ]; then
    tls_lower=$(printf '%s' "$tls_dir" | tr '[:upper:]' '[:lower:]')
    root_lower=$(printf '%s' "$root_real" | tr '[:upper:]' '[:lower:]')
    case "$tls_lower" in
      "$root_lower"/.git | "$root_lower"/.git/*) tls_refuse "$env_tls" "it is inside .git" ;;
    esac
  # A checkout that has a .git must answer `git ls-files`: if git is missing or refuses the repository (for
  # example "dubious ownership" after sudo), the answer is unknown and the .env value is refused, not accepted.
  # safe.directory on the command line applies to this one call only and changes no git config.
    if [ -e "$root_real/.git" ]; then
      command -v git > /dev/null || tls_refuse "$env_tls" "the checkout has a .git but git is not installed, so tracked files cannot be checked"
      # :(icase) so a case-insensitive file system cannot reach tracked files as ./SCRIPTS (#1020).
      tracked=$(git -c "safe.directory=$root_real" -C "$root_real" ls-files -- ":(icase)$tls_dir" 2> /dev/null) ||
        tls_refuse "$env_tls" "git ls-files failed in the checkout, so tracked files cannot be checked"
      [ -z "$tracked" ] || tls_refuse "$env_tls" "it holds files that git tracks in the checkout"
    fi
  fi
fi
echo "restore: TLS directory: $tls_dir$([ "$force" -eq 0 ] || printf ' (--force empties it before the restore)')" >&2

# Mounts: the volumes, the TLS directory and (when the archive has it) .agent-vm-image. Never the repository.
mounts=()
for v in "${VOLUMES[@]}"; do
  name="${project}_${v}"
  docker volume create "$name" > /dev/null
  mounts+=(-v "$name:/restore/volumes/$v")
done
for v in "${LIGHT_VOLUMES[@]}" "${OPTIONAL_VOLUMES[@]}"; do
  if has_match "$names" -E "^volumes/$v(/|\$)"; then
    name="${project}_${v}"
    docker volume create "$name" > /dev/null
    mounts+=(-v "$name:/restore/volumes/$v")
  fi
done
# A light backup (#1017) holds none of the light volumes. When this host still has them from a full stack, they are
# mounted too, so a restore without --force stops on them like on any other non-empty volume, and --force empties
# them: otherwise the restored database would sit next to an old object store and old computer state (#1097).
if existing_volumes=$(docker volume ls -q); then
  for v in "${LIGHT_VOLUMES[@]}"; do
    has_match "$names" -E "^volumes/$v(/|\$)" && continue
    name="${project}_${v}"
    if has_match "$existing_volumes" -Fx -- "$name"; then
      echo "restore: this backup has no $v but the volume $name exists on this host$([ "$force" -eq 0 ] || printf '; --force empties it')" >&2
      mounts+=(-v "$name:/restore/volumes/$v")
    fi
  done
else
  die "docker volume ls failed, so this script cannot tell whether old light-stack volumes exist. No data was restored."
fi
mkdir -p "$tls_dir"
mounts+=(-v "$tls_dir:/restore/files/tls")
vm_dir=$root/.agent-vm-image
if [ "$has_vm" -eq 1 ]; then
  mkdir -p "$vm_dir"
  mounts+=(-v "$vm_dir:/restore/files/repo/.agent-vm-image")
fi

if [ "$force" -eq 0 ]; then
  nonempty=$(docker run --rm "${mounts[@]}" "$IMAGE" sh -c \
    'for d in /restore/volumes/*; do [ -z "$(ls -A "$d")" ] || echo "volume $(basename "$d")"; done
     [ -z "$(ls -A /restore/files/tls)" ] || echo "TLS directory"
     [ ! -d /restore/files/repo/.agent-vm-image ] || [ -z "$(ls -A /restore/files/repo/.agent-vm-image)" ] || echo ".agent-vm-image"')
  if [ -s "$root/.env" ]; then nonempty="$nonempty
.env"; fi
  [ -z "$nonempty" ] || die "not empty, nothing changed (use --force to replace it):
$nonempty"
fi

# D4 (#179): hold the proxy back while erasures are not re-applied. The marker lists the subject hashes only. With
# entries it is written BEFORE the first destructive step, so a restore that fails half-way still leaves the guard.
pending=$root/deploy/rendered/erasure-pending
if [ -n "$ledger_entries" ]; then
  mkdir -p "$root/deploy/rendered"
  pendingtmp=$(mktemp "$root/deploy/rendered/.erasure-pending.XXXXXX")
  printf '%s\n' "$ledger_entries" > "$pendingtmp"
  mv -f "$pendingtmp" "$pending"
fi
# A progress note (and the user ids of reapply-erasures.sh --store uids) belong to the data of an earlier restore: this restore brings the erased
# accounts back again, so the note must not suggest a store is already clean. Removed on every restore, also one with
# no ledger entries that keeps an existing marker.
rm -f "$root/deploy/rendered/erasure-reapplied" "$root/deploy/rendered/erasure-uids"

if [ "$force" -eq 1 ]; then
  # --force replaces, it does not merge: empty the targets first so no stale file survives.
  docker run --rm "${mounts[@]}" "$IMAGE" sh -c \
    'for d in /restore/volumes/* /restore/files/tls /restore/files/repo/.agent-vm-image; do
       if [ -d "$d" ]; then find "$d" -mindepth 1 -delete; fi
     done'
fi

age -d -i "$identity" "$snap" | docker run --rm -i "${mounts[@]}" "$IMAGE" tar -C /restore -xpf - "${members[@]}"
mv -f "$envtmp" "$root/.env"
envtmp=
# The marker is removed only when a ledger was read in full and holds no entries; a missing ledger or an empty
# MAGNET_ERASURE_LEDGER cannot show that an existing marker is stale, so it is kept.
if [ -n "$ledger_entries" ]; then
  echo "restore: $(printf '%s\n' "$ledger_entries" | wc -l | tr -d ' ') completed erasure(s) in $ledger must be re-applied to this restored data BEFORE the service takes traffic. DO NOT START THE FULL STACK YET: the erasure-guard holds back only the proxy (while $pending exists); every other service (for example task-scheduler, agent-runtime, agent-worker, channel-gateway, connector-runner, computer-runtime, oauth-broker) would still start and could act for those accounts. Run install.sh --render-realm, start only the data stores (postgres, vault, minio, keycloak), erase each listed account again with deploy/backup/reapply-erasures.sh, one --store at a time: uids, postgres, vault, minio, computer, keycloak (the erasure worker runs in agent-runtime/agent-worker, which must stay stopped), delete that file once every store has its note in deploy/rendered/erasure-reapplied, then start the stack (deploy/backup/README.md, \"Erasures and restore\")." >&2
elif [ "$ledger_read" -eq 1 ]; then
  rm -f "$pending"
elif [ -e "$pending" ] || [ -L "$pending" ]; then
  echo "restore: WARNING: $pending is kept: no ledger was read, so it cannot be shown to be stale. The proxy stays down until you re-apply those erasures and delete it yourself. The guard holds back only the proxy: do not start the other services before that (deploy/backup/README.md, \"Erasures and restore\")." >&2
fi
cat <<'MSG'
restore: done. If erasures are pending (see above): run step 1, then start ONLY the data stores (docker compose --env-file .env --env-file deploy/compose/production.env -f docker-compose.yml -f deploy/compose/proxy.yml up -d postgres vault minio keycloak), re-erase each store with deploy/backup/reapply-erasures.sh (uids, postgres, vault, minio, computer, keycloak), delete deploy/rendered/erasure-pending once every store has its note in deploy/rendered/erasure-reapplied, then run step 2. Start the stack the way the installer does, not with a bare `docker compose up -d`:
  1. deploy/install.sh --render-realm      (backups do not hold deploy/rendered; the proxy overlay and keycloak need it)
  2. docker compose --env-file .env --env-file deploy/compose/production.env \
       -f docker-compose.yml -f deploy/compose/proxy.yml up -d --build
The proxy starts only if sign-up is closed in the restored database (signup-guard). If it is open, the
proxy stays down: close it in the Keycloak admin console (ssh -L 8080:127.0.0.1:8080), then run 2 again.
A Compose install without the bundled proxy: docker compose up -d
MSG
# Say so when the archive was made for a classical recipient (made before the post-quantum default, or with
# --allow-legacy-recipient). age-inspect is not in every age release (the plan says 1.4.0; 1.3.1 has it); when it is missing, or on any doubt, say
# nothing. Information only: a restore never refuses an old backup.
if command -v age-inspect > /dev/null; then
  inspected=$(age-inspect --json "$snap" 2> /dev/null) || inspected=
  classical='"postquantum": *"no"'
  if [[ "$inspected" =~ $classical ]]; then
    echo "restore: NOTE: this backup was encrypted to a classical (not post-quantum) recipient. Whoever keeps a copy of it can decrypt it later with a quantum computer. See deploy/backup/README.md, \"Backups made before this change\"." >&2
  fi
fi
