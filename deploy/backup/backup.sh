#!/usr/bin/env bash
# Encrypted backup of a Compose install's state (#1020, finding 1 of the security triage).
#
# A backup holds the Vault unseal key next to vault-data, every password in .env, the only copy of
# TEMPORAL_PAYLOAD_KEY and the CA and signing keys: anyone who reads one plaintext backup owns the
# install. So this script only ever writes an age-encrypted file. The tar stream goes straight from
# the container into `age`; no plaintext tarball or temporary file is created, and there is no
# option to turn the encryption off.
#
#   deploy/backup/backup.sh --recipient age1pq1... --out /path/to/dir
#   deploy/backup/backup.sh --recipient-file operator.pub --out /path/to/dir
#
# The recipient is a PUBLIC post-quantum age key (age1pq1... or age1tagpq1..., from age 1.3.0:
# `age-keygen -pq`). A classical age1... key, an ssh-ed25519 or an ssh-rsa key is refused unless
# --allow-legacy-recipient is given (see deploy/backup/README.md). Keep the private key off this
# server: restore needs it, nothing else does. See deploy/backup/README.md.
#
# Options and environment:
#   --recipient KEY         age post-quantum public key; repeatable. MAGNET_BACKUP_RECIPIENT also works.
#   --recipient-file FILE   age recipients file (one public key per line; every line must be post-quantum); repeatable.
#   --allow-legacy-recipient  also accept a classical age1..., ssh-ed25519 or ssh-rsa recipient, and an age older than
#                           1.3.0. The backup is then NOT protected against a future quantum computer. A flag on
#                           purpose: there is no environment variable, so it cannot be left on unseen.
#   --out DIR               directory for the backup (created with mode 700). Required.
#                           One backup.sh runs per --out at a time (a lock on the directory); a second one stops.
#   --skip-vm-image         leave out .agent-vm-image (large, and rebuildable with `pnpm vm:image`).
#   --light                 the install runs the light override (deploy/compose/light.yml, #1017): minio-data and
#                           computer-runtime-state may be missing; they are backed up when they exist.
#                           Without this option a missing volume stops the backup. Also set COMPOSE_FILE to
#                           docker-compose.yml:deploy/compose/light.yml, as for every Compose command.
#   --keep N                after this backup is complete, delete the older backups in --out and keep the newest N
#                           (N is at least 2). Never deleted: the newest, the pre-update backup that deploy/update.sh
#                           --rollback would restore (OUT/update.log), and anything that would leave fewer than N. Only
#                           files named exactly magnet-backup-YYYYMMDDTHHMMSSZ.tar.age and their .sha256 are touched.
#                           Stale .partial files and .magnet-restore.* directories older than a day are removed too.
#                           Deleting is not scrubbing, and copies off this server are yours to expire (README).
#   --max-age-days D        after this backup is complete, delete the backups in --out whose file-name timestamp is
#                           more than D days old (D is a whole number of at least 1). This is the retention limit:
#                           a backup older than D days is deleted, with its .sha256, even if it is the pre-update
#                           backup of OUT/update.log (that one is exempt only while it is younger than D) and even
#                           if --keep N would leave fewer than N. Never expired by age: the newest 2 backups (a fast clock
#                           must not leave one), and a file dated more than a day ahead (warns, exit 1). Never deleted: the
#                           backup just made. Age is the
#                           UTC time in the name, not the file's mtime. Same file-name rules and leftover clean-up
#                           as --keep; with both options a backup goes when either one says so. It runs only when
#                           backup.sh succeeds, so a server that stops making backups stops expiring them too.
#   --keep-running          do not stop the stack. The copy may be inconsistent: only for a stack
#                           that is already stopped, or a test.
#
# The archive also holds files/VERSION: the git commit of this checkout, the newest file name in
# db/migrations and the backup format number. restore.sh uses it to refuse a restore into a checkout
# that is older than the database in the backup (migrations only go forward). Not secret.
#
#   COMPOSE_PROJECT_NAME    Compose project; default is the repository directory name, as Compose does.
#   MAGNET_TLS_DIR          TLS directory; default infra/tls/dev under the repository.
#   MAGNET_BACKUP_IMAGE     image that runs tar (default alpine:3.24, pinned by digest).
#   Standard Compose variables (COMPOSE_FILE, COMPOSE_ENV_FILES) apply to the stop and start.
set -euo pipefail
umask 077

VOLUMES=(postgres18-data vault-data vault-init-data spire-server-data spire-agent-data)
# The volumes the light override removes (deploy/compose/light.yml). Required, like VOLUMES, unless --light.
LIGHT_VOLUMES=(minio-data computer-runtime-state)
# Deliberately NOT backed up: computer-runtime-cold-tier holds the VM archives, and an archive that came from a
# snapshot holds the guest's memory unencrypted (browser sessions, the VM's 30-day key). A copy would outlive the
# account erasure of that data (#11). computer-runtime-state is backed up: it holds the home disks, and any
# local snapshots in it are in the backup too (deploy/backup/README.md, "What the backup does not hold").
COLD_TIER_VOLUME=computer-runtime-cold-tier
# Only the bundled TLS proxy overlay creates this one (ACME account and issued certificates). It is backed up
# when it exists, so an install without the proxy still works; restoring it saves four new certificate
# requests, which Let's Encrypt rate-limits (#1020).
OPTIONAL_VOLUMES=(proxy-data)
# Pinned by digest (the multi-arch index of alpine:3.24), so a moved tag cannot change what runs as root
# on the volumes. Update tag and digest together in backup.sh and restore.sh.
IMAGE=${MAGNET_BACKUP_IMAGE:-alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf}

# Layout of the archive. Raise it when the members change in a way an older restore.sh must refuse;
# restore.sh refuses a backup whose format is higher than the one it knows.
FORMAT=1

die() { echo "backup: $*" >&2; exit 1; }

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
recipients=()
recipient_files=()
out=
skip_vm=0
keep_running=0
light=0
keep=
max_age=
legacy=0

if [ -n "${MAGNET_BACKUP_RECIPIENT:-}" ]; then recipients+=("$MAGNET_BACKUP_RECIPIENT"); fi
while [ $# -gt 0 ]; do
  case "$1" in
    --recipient) [ $# -ge 2 ] || die "--recipient needs a value"; recipients+=("$2"); shift 2 ;;
    --recipient-file) [ $# -ge 2 ] || die "--recipient-file needs a value"; recipient_files+=("$2"); shift 2 ;;
    --out) [ $# -ge 2 ] || die "--out needs a value"; out=$2; shift 2 ;;
    --skip-vm-image) skip_vm=1; shift ;;
    --light) light=1; shift ;;
    --allow-legacy-recipient) legacy=1; shift ;;
    --keep)
      [ $# -ge 2 ] || die "--keep needs a value"
      [[ "$2" =~ ^[0-9]{1,6}$ ]] && [ "$((10#$2))" -ge 2 ] || die "--keep needs a whole number of at least 2 (the newest backup and the one before it are the way back)"
      keep=$((10#$2)); shift 2 ;;
    --max-age-days)
      [ $# -ge 2 ] || die "--max-age-days needs a value"
      [[ "$2" =~ ^[0-9]{1,5}$ ]] && [ "$((10#$2))" -ge 1 ] || die "--max-age-days needs a whole number of at least 1"
      max_age=$((10#$2)); shift 2 ;;
    --keep-running) keep_running=1; shift ;;
    -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
done

[ -n "$out" ] || die "--out DIR is required"
if [ ${#recipients[@]} -eq 0 ] && [ ${#recipient_files[@]} -eq 0 ]; then
  die "an age public key is required (--recipient or --recipient-file); a backup is never written unencrypted"
fi
# Post-quantum age recipients: age1pq1... (hybrid ML-KEM-768 + X25519) and age1tagpq1... (age 1.3.0 and newer).
PQ_RECIPIENT_RE='^(age1pq1|age1tagpq1)[a-z0-9]+$'
legacy_hint="to accept a classical recipient anyway, pass --allow-legacy-recipient (the backup is then not protected against a future quantum computer)"
# Reject anything that is not a public key. Most important: a private key given by mistake would
# encrypt the backup to a key that sits on this server, and would print nothing wrong.
for r in "${recipients[@]}"; do
  case "$r" in
    *AGE-SECRET-KEY* | *PRIVATE\ KEY*) die "recipient is a private key; give the PUBLIC key (age1pq1...)" ;;
  esac
  if [[ "$r" =~ $PQ_RECIPIENT_RE ]]; then continue; fi
  [ "$legacy" -eq 1 ] || die "recipient is not a post-quantum age public key (age1pq1... or age1tagpq1..., made with age-keygen -pq, age 1.3.0 or newer). A classical age1... key, ssh-ed25519 and ssh-rsa can be decrypted later by a quantum computer, and a backup is kept for years. $legacy_hint. Nothing was changed."
  case "$r" in
    age1[a-z0-9]*) ;;
    ssh-ed25519\ * | ssh-rsa\ *) ;;
    *) die "recipient is not an age public key (age1...) or an ssh public key" ;;
  esac
done
for f in "${recipient_files[@]}"; do
  [ -r "$f" ] || die "cannot read recipient file: $f"
  if grep -q 'AGE-SECRET-KEY\|PRIVATE KEY' "$f"; then
    die "recipient file $f holds a private key; give a file with public keys only"
  fi
  if [ "$legacy" -eq 1 ]; then
    grep -qE '^(age1|ssh-ed25519 |ssh-rsa )' "$f" || die "recipient file $f holds no public key"
    continue
  fi
  # Every line that is not blank or a comment must be post-quantum: one classical line would let that key open the backup.
  pq_lines=0
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    case "$line" in '' | '#'*) continue ;; esac
    [[ "$line" =~ $PQ_RECIPIENT_RE ]] || die "recipient file $f holds a recipient that is not a post-quantum age public key (age1pq1... or age1tagpq1...). Every line must be one. $legacy_hint. Nothing was changed."
    pq_lines=$((pq_lines + 1))
  done < "$f"
  [ "$pq_lines" -gt 0 ] || die "recipient file $f holds no public key"
done
command -v age > /dev/null || die "age is not installed (age 1.3.0 or newer is needed for a post-quantum key: https://github.com/FiloSottile/age/releases; Debian trixie ships 1.2.1, which cannot)"
if [ "$legacy" -eq 1 ]; then
  echo "backup: WARNING: --allow-legacy-recipient: a classical recipient can be decrypted later by a quantum computer; this backup is not protected against that" >&2
else
  # Before anything is stopped or written. An age that cannot make post-quantum files would fail later with a less clear message.
  age_version=$(age --version 2> /dev/null | head -n 1) || age_version=
  if [[ "$age_version" =~ ([0-9]+)\.([0-9]+) ]] && { [ "${BASH_REMATCH[1]}" -gt 1 ] || { [ "${BASH_REMATCH[1]}" -eq 1 ] && [ "${BASH_REMATCH[2]}" -ge 3 ]; }; }; then :; else
    die "age ${age_version:-(version unknown)} cannot encrypt to a post-quantum key: age 1.3.0 or newer is needed. Install it from https://github.com/FiloSottile/age/releases (Debian trixie ships 1.2.1). $legacy_hint. Nothing was changed."
  fi
fi
command -v docker > /dev/null || die "docker is not installed"

age_args=()
for r in "${recipients[@]}"; do age_args+=(-r "$r"); done
for f in "${recipient_files[@]}"; do age_args+=(-R "$f"); done

project=${COMPOSE_PROJECT_NAME:-$(basename "$root" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')}
tls_dir=${MAGNET_TLS_DIR:-infra/tls/dev}
case "$tls_dir" in /*) ;; *) tls_dir=$root/$tls_dir ;; esac

[ -f "$root/.env" ] || die "$root/.env not found"
[ -d "$tls_dir" ] || die "TLS directory not found: $tls_dir"
# Compose volume names are <project>_<volume>; every one must exist, or the backup would be silently partial.
mounts=()
for v in "${VOLUMES[@]}"; do
  name="${project}_${v}"
  docker volume inspect "$name" > /dev/null 2>&1 || die "volume $name not found (set COMPOSE_PROJECT_NAME if the project is not '$project')"
  mounts+=(-v "$name:/backup/volumes/$v:ro")
done
for v in "${LIGHT_VOLUMES[@]}"; do
  name="${project}_${v}"
  if docker volume inspect "$name" > /dev/null 2>&1; then
    mounts+=(-v "$name:/backup/volumes/$v:ro")
  elif [ "$light" -eq 1 ]; then
    echo "backup: --light: no volume $name, skipped"
  else
    die "volume $name not found (set COMPOSE_PROJECT_NAME if the project is not '$project'; on the light stack, deploy/compose/light.yml, use --light)"
  fi
done
for v in "${OPTIONAL_VOLUMES[@]}"; do
  name="${project}_${v}"
  if docker volume inspect "$name" > /dev/null 2>&1; then mounts+=(-v "$name:/backup/volumes/$v:ro"); fi
done
if docker volume inspect "${project}_${COLD_TIER_VOLUME}" > /dev/null 2>&1; then
  echo "backup: ${project}_${COLD_TIER_VOLUME} is not backed up on purpose (VM archives with unencrypted guest memory; see deploy/backup/README.md)"
fi
members=(volumes files/repo/.env files/tls)
mounts+=(-v "$root/.env:/backup/files/repo/.env:ro" -v "$tls_dir:/backup/files/tls:ro")
if [ "$skip_vm" -eq 0 ] && [ -d "$root/.agent-vm-image" ]; then
  members+=(files/repo/.agent-vm-image)
  mounts+=(-v "$root/.agent-vm-image:/backup/files/repo/.agent-vm-image:ro")
fi

# files/VERSION: what restore.sh checks the checkout against. Worked out before anything is stopped or
# written. The newest migration is by file name, the order packages/db/src/migrate.ts applies them in.
newest_migration=$(cd "$root/db/migrations" 2> /dev/null && LC_ALL=C ls -1 | grep -E '^[0-9]{4}_[A-Za-z0-9_.-]+\.sql$' | LC_ALL=C sort | tail -n 1) || true
[ -n "$newest_migration" ] || die "no migration found in $root/db/migrations; this does not look like a Magnet checkout"
commit=$(git -C "$root" rev-parse HEAD 2> /dev/null) || commit=
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || commit=unknown
version_file=

mkdir -p "$out"
chmod 700 "$out"
# One backup.sh per --out at a time (#1108 I1). Rotation deletes the .partial files of "earlier" stamps and old
# backups, which would destroy the file another run is still writing. The lock is taken before the stack is
# stopped and held to the end (rotation included); the kernel drops it when this process dies. The lock is on
# the directory itself, so no file is left in --out. It is not update.sh's .update.lock: update.sh holds that one
# while it runs this script. Without flock(1) the check is skipped.
if command -v flock > /dev/null; then
  exec 8< "$out"
  flock -n 8 || die "another backup.sh is running in $out"
else
  echo "backup: WARNING: flock is not installed; two backups in the same --out are not prevented" >&2
fi
stamp=$(date -u +%Y%m%dT%H%M%SZ)
final="$out/magnet-backup-$stamp.tar.age"
partial="$final.partial"
[ ! -e "$final" ] || die "$final already exists"

compose() { (cd "$root" && docker compose "$@"); }
was_running=
if [ "$keep_running" -eq 0 ]; then
  was_running=$(compose ps --status running -q)
  if [ -n "$was_running" ]; then
    echo "backup: stopping the stack for a consistent copy"
    compose stop
  fi
fi

cleanup() {
  rm -f "$partial"
  if [ -n "$version_file" ]; then rm -f "$version_file"; fi
  if [ -n "$was_running" ]; then
    echo "backup: starting the stack again"
    compose start || echo "backup: WARNING: could not start the stack; run 'docker compose start'" >&2
  fi
}
trap cleanup EXIT

# The marker is in the encrypted archive, so the sha256 of the backup covers it. It says which checkout made
# the backup, no more: it is not a signature.
version_file=$(mktemp "$out/.version.XXXXXX")
printf 'magnet-backup-format=%s\ncommit=%s\nnewest-migration=%s\n' "$FORMAT" "$commit" "$newest_migration" > "$version_file"
members+=(files/VERSION)
mounts+=(-v "$version_file:/backup/files/VERSION:ro")

# tar writes to the pipe, age encrypts it into the .partial file. pipefail fails the run if either fails.
docker run --rm "${mounts[@]}" "$IMAGE" tar -C /backup -cf - "${members[@]}" | age "${age_args[@]}" -o "$partial"
[ -s "$partial" ] || die "empty backup"
mv "$partial" "$final"
trap - EXIT
rm -f "$version_file"
if [ -n "$was_running" ]; then
  echo "backup: starting the stack again"
  compose start || echo "backup: WARNING: could not start the stack; run 'docker compose start'" >&2
fi

if command -v sha256sum > /dev/null; then sum=$(sha256sum "$final" | cut -d' ' -f1); else sum=$(shasum -a 256 "$final" | cut -d' ' -f1); fi
printf '%s  %s\n' "$sum" "$(basename "$final")" > "$final.sha256"
echo "backup: wrote $final (mode $(stat -c %a "$final"), $(stat -c %s "$final") bytes, encrypted with age)"
echo "backup: version marker: format $FORMAT, commit $commit, newest migration $newest_migration"
echo "backup: sha256 $sum"
echo "backup: record this sha256 somewhere that is NOT this server; restore.sh needs it (--sha256) to refuse a swapped file."
echo "backup: copy it off this server. Restoring needs the age PRIVATE key; do not keep that key here."

# Rotation (#1020, S7 items 17-20). Only here: the new backup is complete (moved from .partial, non-empty, .sha256
# written). Any failure above exits before this point and deletes nothing.
BACKUP_RE='^magnet-backup-[0-9]{8}T[0-9]{6}Z\.tar\.age$'
rotate() {
  local f name target="" rec keepers=0 failed=0 cutoff="" soon="" file_stamp too_old over_count
  local recent=0 future=0 expired=0
  # --max-age-days: a backup whose name stamp sorts before the cutoff stamp is too old (fixed-width UTC stamps
  # compare as text). A clock that cannot be read leaves the age unknown: rotate nothing.
  if [ -n "$max_age" ]; then
    local now
    now=$(date -u +%s) &&
      cutoff=$(date -u -d "@$((now - max_age * 86400))" +%Y%m%dT%H%M%SZ) &&
      soon=$(date -u -d "@$((now + 86400))" +%Y%m%dT%H%M%SZ) || cutoff=
    if ! [[ "$cutoff" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || ! [[ "$soon" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
      echo "backup: WARNING: could not work out the cutoff for --max-age-days; nothing was rotated" >&2
      return 1
    fi
  fi
  # The backup deploy/update.sh --rollback restores: the last pre-update record of OUT/update.log.
  # A log that exists but cannot be read (mode 000, root-owned, a directory, a dangling link) leaves the target
  # unknown: rotate nothing rather than delete the backup --rollback needs.
  if [ -e "$out/update.log" ] || [ -L "$out/update.log" ]; then
    local log
    if ! log=$(cat -- "$out/update.log" 2>/dev/null); then
      echo "backup: WARNING: $out/update.log cannot be read; nothing was rotated (the rollback target is unknown)" >&2
      return 1
    fi
    rec=$(printf '%s\n' "$log" | grep -E '^[0-9]{8}T[0-9]{6}Z pre-update ' | tail -n 1 || true)
    if [ -n "$rec" ]; then
      target=$(printf '%s\n' "$rec" | sed -n 's/.* file=\([^ ]*\) .*/\1/p')
      if ! [[ "$target" =~ $BACKUP_RE ]]; then
        echo "backup: WARNING: $out/update.log has a pre-update record that names no backup file; nothing was rotated" >&2
        return 1
      fi
    fi
  fi
  while IFS= read -r name; do
    [[ "$name" =~ $BACKUP_RE ]] || continue
    keepers=$((keepers + 1))
    file_stamp=${name#magnet-backup-}
    file_stamp=${file_stamp%.tar.age}
    too_old=0
    if [ -n "$cutoff" ]; then
      if [[ "$file_stamp" > "$stamp" ]]; then
        # Dated after this run: the clock ran fast when it was written, or it has been set back since. Its age
        # cannot be judged, so it is never expired by --max-age-days, and it does not count towards the newest 2.
        if [[ "$file_stamp" > "$soon" ]]; then
          echo "backup: WARNING: $name is dated more than a day in the future; it is NOT expired. Check the clock, then delete it yourself if it is stale" >&2
          future=$((future + 1))
        else
          echo "backup: WARNING: $name is dated slightly in the future (after $stamp); it is kept" >&2
        fi
      else
        recent=$((recent + 1))
        # The newest 2 backups (the new one and the one before it) are never expired by age, so a clock that runs
        # fast cannot leave a single, possibly bad, backup. The cost: after a gap longer than D days the one older
        # backup is deleted by the next run, not this one.
        if [ "$recent" -gt 2 ] && [[ "$file_stamp" < "$cutoff" ]]; then too_old=1; fi
      fi
    fi
    over_count=0
    if [ -n "$keep" ] && [ "$keepers" -gt "$keep" ]; then over_count=1; fi
    [ "$over_count" -eq 1 ] || [ "$too_old" -eq 1 ] || continue
    [ "$name" != "$(basename "$final")" ] || continue # never the backup just made, even if the clock went back
    if [ "$name" = "$target" ]; then
      if [ "$too_old" -eq 0 ]; then
        echo "backup: keeping $name: the pre-update backup of the last update (rollback target)"
        continue
      fi
      echo "backup: $name is the rollback target but older than $max_age days; deleting it (--max-age-days is the retention limit)"
    fi
    if rm -f -- "$out/$name" "$out/$name.sha256"; then
      echo "backup: rotated out $name"
      [ "$too_old" -eq 0 ] || expired=$((expired + 1))
    else echo "backup: WARNING: could not delete $name" >&2; failed=1; fi
  done < <(cd "$out" && find . -maxdepth 1 -type f -name 'magnet-backup-*.tar.age' -printf '%f\n' | sort -r)
  if [ -n "$max_age" ]; then
    echo "backup: retention $max_age days: $expired expired backup(s) deleted"
    [ "$future" -eq 0 ] || failed=1
    # A copy with a near-miss name (a .bak, a "(1)", a rename) is not rotated: say so, never delete it.
    while IFS= read -r name; do
      [[ "$name" =~ $BACKUP_RE ]] && continue
      [[ "$name" =~ ^magnet-backup-[0-9]{8}T[0-9]{6}Z\.tar\.age\.(sha256|partial)$ ]] && continue
      echo "backup: WARNING: $name looks like a backup but is not named like one, so it is never expired. It may hold secrets: delete it yourself if it is stale" >&2
    done < <(cd "$out" && find . -maxdepth 1 -name 'magnet-backup-*' -printf '%f\n' | sort)
  fi
  # Leftovers of runs that died: a .partial from an earlier stamp than this run, an old restore working copy.
  while IFS= read -r name; do
    [[ "$name" =~ ^magnet-backup-[0-9]{8}T[0-9]{6}Z\.tar\.age\.partial$ ]] || continue
    [ "${name#magnet-backup-}" \< "$stamp" ] || continue
    rm -f -- "$out/$name" && echo "backup: removed leftover $name" || failed=1
  done < <(cd "$out" && find . -maxdepth 1 -type f -name 'magnet-backup-*.partial' -printf '%f\n')
  while IFS= read -r name; do
    [[ "$name" =~ ^\.magnet-restore\.[A-Za-z0-9]+$ ]] || continue
    rm -rf -- "$out/$name" && echo "backup: removed leftover $name" || failed=1
  done < <(cd "$out" && find . -maxdepth 1 -type d -name '.magnet-restore.*' -mmin +1440 -printf '%f\n')
  return "$failed"
}
if [ -n "$keep" ] || [ -n "$max_age" ]; then
  rotate || { echo "backup: this backup is complete, but the rotation did not finish (see above)" >&2; exit 1; }
fi
