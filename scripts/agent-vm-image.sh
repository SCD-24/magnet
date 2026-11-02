#!/usr/bin/env bash
# Builds the Firecracker VM image from deploy/docker/agent-vm.Dockerfile (unchanged): exports the
# container filesystem, overlays deploy/agent-vm/firecracker/rootfs, packs a sparse ext4 rootfs and
# fetches the pinned Firecracker release and guest kernel. Not run by the unit suite.
# Rootless apart from the container engine; needs fakeroot (or run as root), mkfs.ext4 (e2fsprogs),
# curl, tar, sha256sum, md5sum. See deploy/agent-vm/firecracker/README.md.
#
# Inputs (environment, defaults in brackets):
#   CONTAINER_ENGINE   engine command, e.g. docker or "podman" [docker]; podman builds use --network=host.
#   OUT                output root [./.agent-vm-image]
#   VM_IMAGE_VERSION   output subdirectory, the FirecrackerDriver image_version [git short sha, else dev]
#   IMAGE_SIZE         sparse rootfs size, passed to truncate -s [4G]
#   AGENT_VM_IMAGE     tag for the intermediate container image [magnet/agent-vm:firecracker]
#   AGENT_VM_SKIP_BUILD=1  reuse an image already loaded under AGENT_VM_IMAGE.
#   BOOT_ARGS          kernel command line recorded in the manifest
#                      [console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/sbin/init]
#   DOWNLOAD_DIR       cache for downloaded archives [$OUT/dl]
#   KEYSET_ROOT_PUBKEY key-set root public key, 64 hex chars (raw Ed25519), baked into the image at
#                      /usr/local/share/magnet/keyset-root.pub. Required unless KEYSET_ROOT_KEY_PEM is set.
#   KEYSET_ROOT_KEY_PEM  path to the PKCS#8 Ed25519 root private key PEM; the public key is derived
#                      with openssl when KEYSET_ROOT_PUBKEY is unset. The PEM is only read, never copied.
#                      With AGENT_VM_SKIP_BUILD=1 the key is only recorded in the manifest: the reused
#                      image must already have been built with the same key.
#
# Outputs:
#   $OUT/$VM_IMAGE_VERSION/rootfs.ext4     root filesystem (/dev/vda); /dev/vdb is mounted at /home (nofail)
#   $OUT/$VM_IMAGE_VERSION/vmlinux         Firecracker CI kernel 6.1.155 (md5 verified)
#   $OUT/$VM_IMAGE_VERSION/manifest.json   version, git sha, keyset root public key, sha256 of each file, boot_args,
#                                          and digest: sha256 over the file hashes, new on every build
#                                          (computer-runtime cold-boots a VM whose recorded digest differs)
#   $OUT/bin/firecracker, $OUT/bin/jailer  Firecracker v1.17.0 (sha256 verified)
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

FC_VER=v1.17.0
KERNEL_URL=https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.15/x86_64/vmlinux-6.1.155
KERNEL_MD5=44d1aea84475e5bed0dd4f27ddfca550

read -r -a engine <<<"${CONTAINER_ENGINE:-docker}"
git_sha=$(git rev-parse HEAD 2>/dev/null || echo unknown)
version=${VM_IMAGE_VERSION:-$(git rev-parse --short HEAD 2>/dev/null || echo dev)}
out=${OUT:-$root/.agent-vm-image}
size=${IMAGE_SIZE:-4G}
tag=${AGENT_VM_IMAGE:-magnet/agent-vm:firecracker}
boot_args=${BOOT_ARGS:-console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda rw init=/sbin/init}
dl=${DOWNLOAD_DIR:-$out/dl}

if [ -z "${KEYSET_ROOT_PUBKEY:-}" ]; then
  [ -n "${KEYSET_ROOT_KEY_PEM:-}" ] \
    || { echo "set KEYSET_ROOT_PUBKEY (64 hex chars) or KEYSET_ROOT_KEY_PEM (path to the root key PEM)" >&2; exit 2; }
  [ -r "$KEYSET_ROOT_KEY_PEM" ] || { echo "cannot read KEYSET_ROOT_KEY_PEM: $KEYSET_ROOT_KEY_PEM" >&2; exit 2; }
  for tool in openssl od tail tr; do
    command -v "$tool" >/dev/null || { echo "missing required tool: $tool" >&2; exit 2; }
  done
  KEYSET_ROOT_PUBKEY=$(openssl pkey -in "$KEYSET_ROOT_KEY_PEM" -pubout -outform DER 2>/dev/null \
    | tail -c 32 | od -An -tx1 -v | tr -d ' \n') \
    || { echo "cannot derive a public key from KEYSET_ROOT_KEY_PEM" >&2; exit 2; }
fi
printf '%s' "$KEYSET_ROOT_PUBKEY" | grep -Eqx '[0-9a-fA-F]{64}' \
  || { echo "KEYSET_ROOT_PUBKEY must be exactly 64 hex characters" >&2; exit 2; }
keyset_root_pubkey=$KEYSET_ROOT_PUBKEY

case "$version" in */* | "" | . | ..) echo "invalid VM_IMAGE_VERSION: $version" >&2; exit 2 ;; esac
for tool in curl tar sha256sum md5sum truncate "${engine[0]}"; do
  command -v "$tool" >/dev/null || { echo "missing required tool: $tool" >&2; exit 2; }
done
mkfs=$(command -v mkfs.ext4 || echo /usr/sbin/mkfs.ext4)
[ -x "$mkfs" ] || { echo "missing required tool: mkfs.ext4 (e2fsprogs)" >&2; exit 2; }
wrap=()
if [ "$(id -u)" -ne 0 ]; then
  command -v fakeroot >/dev/null || { echo "missing required tool: fakeroot (or run as root)" >&2; exit 2; }
  wrap=(fakeroot --)
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/agent-vm-image.XXXXXX")
container=""
cleanup() {
  status=$?
  if [ -n "$container" ]; then "${engine[@]}" rm -f "$container" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

log() { echo "==> $*" >&2; }
fetch() { [ -s "$2" ] || { curl -fsSL --retry 3 -o "$2.part" "$1" && mv "$2.part" "$2"; }; }

# A root-owned $out (created by rootful docker bind-mounting it before this ran) cannot be written.
if [ -d "$out" ] && [ ! -w "$out" ]; then
  echo "$out is not writable (root-owned? compose created it before the first vm:image). Run: sudo chown -R \"\$(id -u):\$(id -g)\" $out" >&2
  exit 1
fi
mkdir -p "$out/bin" "$out/$version" "$dl"

log "downloading firecracker $FC_VER"
fc_url=https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VER
fetch "$fc_url/firecracker-$FC_VER-x86_64.tgz" "$dl/fc.tgz"
fetch "$fc_url/firecracker-$FC_VER-x86_64.tgz.sha256.txt" "$dl/fc.sha"
[ "$(awk '{print $1}' "$dl/fc.sha")" = "$(sha256sum "$dl/fc.tgz" | awk '{print $1}')" ] \
  || { echo "firecracker checksum mismatch" >&2; exit 1; }
mkdir -p "$work/fc"
tar -xzf "$dl/fc.tgz" -C "$work/fc"
install -m 0755 "$work/fc/release-$FC_VER-x86_64/firecracker-$FC_VER-x86_64" "$out/bin/firecracker"
install -m 0755 "$work/fc/release-$FC_VER-x86_64/jailer-$FC_VER-x86_64" "$out/bin/jailer"

log "downloading kernel"
fetch "$KERNEL_URL" "$dl/vmlinux"
[ "$(md5sum "$dl/vmlinux" | awk '{print $1}')" = "$KERNEL_MD5" ] \
  || { echo "kernel checksum mismatch" >&2; exit 1; }
install -m 0644 "$dl/vmlinux" "$out/$version/vmlinux"

if [ "${AGENT_VM_SKIP_BUILD:-}" != 1 ]; then
  build=("${engine[@]}" build -f deploy/docker/agent-vm.Dockerfile --build-arg "GIT_SHA=$git_sha"
    --build-arg "KEYSET_ROOT_PUBKEY=$keyset_root_pubkey" -t "$tag")
  case "${engine[*]}" in *podman*) build+=(--network=host) ;; esac
  log "building $tag"
  "${build[@]}" .
fi

log "exporting container filesystem"
container=$("${engine[@]}" create "$tag")
"${engine[@]}" export "$container" -o "$work/rootfs.tar"

log "packing rootfs.ext4 ($size)"
staging=$work/staging
mkdir -p "$staging"
rootfs=$work/rootfs.ext4
truncate -s "$size" "$rootfs"
# One fakeroot session keeps the tar's uid/gid through to mkfs.ext4 -d.
"${wrap[@]}" bash -euo pipefail -c '
  tar -xpf "$1" -C "$2" --numeric-owner --exclude=./.dockerenv
  # Not -a: that would stamp the builder uid and the checkout modes onto / and /etc. New
  # files are created root-owned with their source mode less umask 022; existing dirs keep theirs.
  umask 022
  # Each overlay file replaces its counterpart. Nothing lands under /etc/magnet: the provisioner owns it.
  cp -R deploy/agent-vm/firecracker/rootfs/. "$2"/
  "$3" -q -F -E root_owner=0:0 -d "$2" "$4"
' _ "$work/rootfs.tar" "$staging" "$mkfs" "$rootfs"
cp --sparse=always "$rootfs" "$out/$version/rootfs.ext4"

log "writing manifest.json"
rootfs_sha=$(sha256sum "$out/$version/rootfs.ext4" | awk '{print $1}')
kernel_sha=$(sha256sum "$out/$version/vmlinux" | awk '{print $1}')
# The image's identity: mkfs.ext4 stamps a fresh UUID and timestamps, so every build differs even
# when VM_IMAGE_VERSION (the directory name) stays the same.
digest=sha256:$(printf 'rootfs.ext4 %s\nvmlinux %s\n' "$rootfs_sha" "$kernel_sha" | sha256sum | awk '{print $1}')
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
cat >"$out/$version/manifest.json" <<JSON
{
  "version": "$(esc "$version")",
  "git_sha": "$(esc "$git_sha")",
  "keyset_root_pubkey": "$(esc "$keyset_root_pubkey")",
  "firecracker": "$FC_VER",
  "files": {
    "rootfs.ext4": { "sha256": "$rootfs_sha" },
    "vmlinux": { "sha256": "$kernel_sha" }
  },
  "boot_args": "$(esc "$boot_args")",
  "digest": "$digest"
}
JSON
log "done: $out/$version"
