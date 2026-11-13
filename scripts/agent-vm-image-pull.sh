#!/usr/bin/env bash
# Installs one agent VM image version into a host image dir (the runtime's FIRECRACKER_IMAGE_DIR,
# AGENT_VM_IMAGE_DIR under Compose). See deploy/agent-vm/firecracker/README.md.
#
# Usage: scripts/agent-vm-image-pull.sh <oci-ref | build-dir> <image_dir>
#   oci-ref    an artifact the agent-vm-image workflow pushed, e.g.
#              ghcr.io/<owner>/magnet-agent-vm-image:<short sha>-<env>; pulled with oras (log in
#              first: oras login ghcr.io).
#   build-dir  a local build, $OUT/<version> of scripts/agent-vm-image.sh.
#
# The source holds manifest.json, vmlinux and rootfs.ext4 or rootfs.ext4.zst. Every file's sha256
# and the digest are checked against manifest.json, the version is assembled sparse in a private
# <image_dir>/.<version>.XXXXXX dir and renamed to <image_dir>/<version>. An existing version is never
# replaced: the same digest is a no-op (exit 0), a different one an error (exit 1). Other versions
# and <image_dir>/bin are never touched. Prints "<version> <digest>" on success.
# Needs: sha256sum, cp, and zstd for a .zst rootfs, oras for an OCI ref.
set -euo pipefail

[ "$#" -eq 2 ] || { echo "usage: $0 <oci-ref | build-dir> <image_dir>" >&2; exit 2; }
source=$1
image_dir=$2

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-vm-image-pull.XXXXXX")
stage=""
cleanup() {
  status=$?
  rm -rf "$work"
  if [ -n "$stage" ]; then rm -rf "$stage"; fi
  exit "$status"
}
trap cleanup EXIT

fail() { echo "error: $*" >&2; exit 1; }

if [ -d "$source" ]; then
  src=$source
else
  command -v oras >/dev/null || { echo "missing required tool: oras" >&2; exit 2; }
  src=$work/pull
  mkdir -p "$src"
  oras pull "$source" -o "$src" >&2
fi

[ -f "$src/manifest.json" ] || fail "$source has no manifest.json"
# The manifest is the one scripts/agent-vm-image.sh writes; read it on one line.
manifest=$(tr -d '\n' <"$src/manifest.json")
field() { printf '%s' "$manifest" | sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"([^\"]*)\".*/\1/p"; }
file_sha() {
  printf '%s' "$manifest" \
    | sed -nE "s/.*\"$1\"[[:space:]]*:[[:space:]]*\{[[:space:]]*\"sha256\"[[:space:]]*:[[:space:]]*\"([0-9a-f]{64})\".*/\1/p"
}
version=$(field version)
digest=$(field digest)
rootfs_sha=$(file_sha 'rootfs\.ext4')
kernel_sha=$(file_sha vmlinux)
case "$version" in */* | "" | . | .. | .*) fail "invalid version in manifest.json: '$version'" ;; esac
if [ -z "$rootfs_sha" ] || [ -z "$kernel_sha" ]; then
  fail "manifest.json lacks a sha256 for rootfs.ext4 or vmlinux"
fi
expected=sha256:$(printf 'rootfs.ext4 %s\nvmlinux %s\n' "$rootfs_sha" "$kernel_sha" | sha256sum | awk '{print $1}')
[ "$digest" = "$expected" ] || fail "manifest.json digest $digest does not match its file hashes"

target=$image_dir/$version
if [ -e "$target" ]; then
  installed=$(sed -nE 's/.*"digest"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p' "$target/manifest.json" 2>/dev/null || true)
  if [ "$installed" = "$digest" ]; then
    echo "$version $digest already installed"
    exit 0
  fi
  fail "$target is already installed with digest ${installed:-unknown}, not $digest; it is never replaced"
fi

mkdir -p "$image_dir"
stage=$(mktemp -d "$image_dir/.$version.XXXXXX")
if [ -f "$src/rootfs.ext4.zst" ]; then
  command -v zstd >/dev/null || { echo "missing required tool: zstd" >&2; exit 2; }
  zstd -dq --sparse "$src/rootfs.ext4.zst" -o "$stage/rootfs.ext4"
elif [ -f "$src/rootfs.ext4" ]; then
  cp --sparse=always "$src/rootfs.ext4" "$stage/rootfs.ext4"
else
  fail "$source has neither rootfs.ext4 nor rootfs.ext4.zst"
fi
[ -f "$src/vmlinux" ] || fail "$source has no vmlinux"
cp "$src/vmlinux" "$src/manifest.json" "$stage/"

# Checked on the staged copies, so the hashes cover the transfer and the copy.
check() {
  local actual
  actual=$(sha256sum "$stage/$1" | awk '{print $1}')
  [ "$actual" = "$2" ] || fail "$1: sha256 mismatch (manifest $2, file $actual)"
}
check rootfs.ext4 "$rootfs_sha"
check vmlinux "$kernel_sha"
chmod -R a+rX,go-w "$stage"

# Each run stages in its own dir, so concurrent installs never share files. rename(2) does not replace
# a non-empty directory, so if another run installed this version first, this mv fails (nothing is replaced).
mv -T "$stage" "$target"
stage=""
echo "$version $digest"
