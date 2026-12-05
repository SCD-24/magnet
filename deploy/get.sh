#!/usr/bin/env bash
# Bootstrap: fetch a Magnet release tarball, check its sha256, unpack it and run deploy/install.sh from it.
#
#   deploy/get.sh --tag TAG --sha256 HEX [--dir DIR] [--url URL | --file TARBALL] [-- INSTALL-ARGS...]
#   deploy/get.sh --help
#
#   --tag TAG        the release tag (letters, digits, . _ -; not dev or latest). Names the default URL and DIR.
#   --sha256 HEX     the expected sha256 of the tarball, 64 hex characters. Required: get this value from the
#                    release notes or the person who made the release, NOT from the same place as the tarball.
#                    With a wrong value nothing is unpacked and nothing is run.
#   --dir DIR        where to unpack (default ./magnet-TAG). Must not exist, or be empty.
#   --url URL        where to download from (https:// or file://). Default:
#                    https://github.com/SCD-24/magnet/archive/refs/tags/TAG.tar.gz. While the repository is
#                    private that URL needs a login this script does not do: download the tarball yourself
#                    (for example with the GitHub CLI) and pass it with --file.
#   --file TARBALL   use a tarball you already downloaded instead of downloading one.
#   -- ARGS...       everything after -- goes to deploy/install.sh unchanged, for example
#                    -- --domain magnet.example.com --pull --image-tag TAG --create-user you@example.com
#                    Without any ARGS the script stops after unpacking and says what to run.
#
# Read it before you run it: it is meant to be downloaded, inspected and then run, not piped into a shell.
# It checks the tarball against the hash you give it, refuses an archive with an absolute or `..` path, a link
# (symlink or hardlink) that points outside the directory, or no deploy/install.sh, and never runs anything from
# the archive before the hash matches. With --file it copies the file once into a private temporary directory and
# hashes, lists and unpacks only that copy. The hash proves that the file is the one the hash belongs to; it does not prove the
# release is good, and the images are not signed. GitHub's automatic source archives are not guaranteed to be
# byte-identical over time: prefer a release asset whose hash was published, and a hash you took yourself. Needs bash, curl (only to download), tar, sha256sum or shasum.
# A tarball install is not a git checkout: deploy/update.sh needs one. Not run on a real host yet.
set -euo pipefail
umask 077

die() { echo "get: $*" >&2; exit 1; }
say() { echo "get: $*"; }

usage_error() { echo "get: $*" >&2; echo "usage: $0 --tag TAG --sha256 HEX [--dir DIR] [--url URL | --file TARBALL] [-- INSTALL-ARGS...]" >&2; exit 2; }

sha_of() {
  if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null; then shasum -a 256 "$1" | cut -d' ' -f1
  else die "neither sha256sum nor shasum is installed"; fi
}

main() {
  local tag="" want="" dir="" url="" file="" have_args=0
  local -a install_args=()
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --tag) [ "$#" -ge 2 ] || usage_error "--tag needs a value"; tag="$2"; shift 2 ;;
      --tag=*) tag="${1#--tag=}"; shift ;;
      --sha256) [ "$#" -ge 2 ] || usage_error "--sha256 needs a value"; want="$2"; shift 2 ;;
      --sha256=*) want="${1#--sha256=}"; shift ;;
      --dir) [ "$#" -ge 2 ] || usage_error "--dir needs a value"; dir="$2"; shift 2 ;;
      --dir=*) dir="${1#--dir=}"; shift ;;
      --url) [ "$#" -ge 2 ] || usage_error "--url needs a value"; url="$2"; shift 2 ;;
      --url=*) url="${1#--url=}"; shift ;;
      --file) [ "$#" -ge 2 ] || usage_error "--file needs a value"; file="$2"; shift 2 ;;
      --file=*) file="${1#--file=}"; shift ;;
      -h | --help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d'; exit 0 ;;
      --) shift; install_args=("$@"); have_args=$#; break ;;
      *) usage_error "unknown option '$1' (install.sh options go after --)" ;;
    esac
  done

  [ -n "$tag" ] || usage_error "--tag is required"
  [[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "--tag '$tag' is not a plain tag (letters, digits, _ . -)"
  case "$(printf '%s' "$tag" | tr 'A-Z' 'a-z')" in dev | latest) die "--tag $tag is not a pinned release" ;; esac
  [ -n "$want" ] || usage_error "--sha256 is required: the expected hash of the tarball, from the release notes"
  [[ "$want" =~ ^[0-9a-fA-F]{64}$ ]] || die "--sha256 must be 64 hex characters"
  want="$(printf '%s' "$want" | tr 'A-F' 'a-f')"
  [ -z "$url" ] || [ -z "$file" ] || usage_error "give --url or --file, not both"
  [ -n "$dir" ] || dir="./magnet-$tag"
  if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ -z "$(ls -A "$dir")" ] || die "$dir already exists and is not an empty directory; choose another --dir"
  fi

  local work tarball target
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  if [ -n "$file" ]; then
    [ -f "$file" ] || die "--file '$file' is not a file"
    # Copy once into the private work dir, then hash, list and unpack only the copy: the caller's path is
    # never read again, so a swap of it after this point cannot get past the hash check.
    tarball="$work/release.tar.gz"
    cp -- "$file" "$tarball" || die "cannot copy --file '$file'"
  else
    [ -n "$url" ] || url="https://github.com/SCD-24/magnet/archive/refs/tags/$tag.tar.gz"
    case "$url" in https://* | file://*) ;; *) die "--url must start with https:// (or file://)" ;; esac
    command -v curl >/dev/null || die "curl is not installed (or download the tarball yourself and pass --file)"
    say "downloading $url"
    tarball="$work/release.tar.gz"
    curl --fail --silent --show-error --location --proto '=https,file' --proto-redir '=https' --max-time 600 --output "$tarball" "$url" \
      || die "download failed (a private repository needs a login this script does not do: download the tarball yourself and pass --file)"
  fi

  local got
  got="$(sha_of "$tarball")"
  [ "$got" = "$want" ] || die "sha256 mismatch: the tarball is $got, expected $want. Nothing was unpacked and nothing was run."
  say "sha256 ok: $got"

  # Look at the member list before unpacking: no absolute path, no `..`, and the installer is there.
  local list
  list="$work/list"
  LC_ALL=C tar -tzf "$tarball" >"$list" || die "$tarball is not a readable gzip tarball"
  [ -s "$list" ] || die "the tarball is empty"
  if grep -qE '(^|/)\.\.(/|$)|^/' "$list"; then die "the tarball has an absolute or '..' path; refusing to unpack it"; fi
  # Links are checked in the listing too, before anything is written: a symlink or a hardlink whose target is
  # absolute or has a `..` part is refused. In `tar -tv` a symlink line reads `NAME -> TARGET` and a hardlink
  # line `NAME link to TARGET`; everything after the first separator is tested, so an odd name only makes the
  # check stricter. -P: GNU tar would otherwise hide the leading / of an absolute hardlink target. The check
  # after unpacking stays as a second line. LC_ALL=C: the listing is parsed, and a translated tar prints
  # `Verknüpfung zu` instead of `link to`, which would let a hardlink through; tar is run in the C locale.
  local l
  while IFS= read -r l; do
    case "$l" in
      l* | h*) ;;
      *) continue ;;
    esac
    case "$l" in
      *" -> "*) target="${l#*" -> "}" ;;
      *" link to "*) target="${l#*" link to "}" ;;
      *) continue ;;
    esac
    if [[ "$target" =~ (^|/|\ )\.\.(/|$) ]] || [[ "$target" =~ (^|\ )/ ]]; then
      die "the tarball has a link ($l) that points outside the directory; refusing to unpack it"
    fi
  done < <(LC_ALL=C tar -tvPzf "$tarball")
  local top
  top="$(head -n 1 "$list" | cut -d/ -f1)"
  [ -n "$top" ] || die "the tarball has no top-level directory"
  # One top-level directory, as `git archive --prefix` and GitHub's archives make it.
  if [ "$(cut -d/ -f1 "$list" | sort -u | wc -l)" -ne 1 ]; then die "the tarball has more than one top-level entry; expected one directory"; fi
  grep -qxF "$top/deploy/install.sh" "$list" || die "the tarball has no $top/deploy/install.sh; this is not a Magnet release"

  # The containers read files of the tree (for example infra/keycloak) as other users, so the tree must not be
  # private: umask 022 for the unpack, then group and others get read (and search on directories) whatever the
  # archive said. install.sh sets its own umask and writes .env with mode 600.
  (umask 022 && mkdir -p "$dir" && tar -xzf "$tarball" -C "$dir" --strip-components=1 --no-same-owner \
    && chmod -R go+rX,go-w "$dir") \
    || die "unpacking failed; $dir may hold a partial copy: remove it before you run this again"
  # A link that points outside the tree would let a later step write elsewhere.
  while IFS= read -r l; do
    target="$(readlink -- "$l")"
    case "$target" in /* | ../* | */../* | .. | */..) die "the tarball has a link ($l) that points outside the directory; remove $dir" ;; esac
  done < <(find "$dir" -type l)
  [ -f "$dir/deploy/install.sh" ] || die "no deploy/install.sh after unpacking; remove $dir"
  chmod 755 "$dir/deploy/install.sh"
  say "unpacked to $dir"

  if [ "$have_args" -eq 0 ]; then
    say "nothing to install yet. Read $dir/deploy/install.sh, then run it, for example:"
    say "  $dir/deploy/install.sh --domain magnet.example.com"
    exit 0
  fi
  say "running deploy/install.sh from the unpacked release"
  cd "$dir"
  # The temporary directory holds the copied or downloaded tarball: remove it now, exec skips the EXIT trap.
  rm -rf "$work"
  trap - EXIT
  exec bash deploy/install.sh "${install_args[@]}"
}

main "$@"
