# Firecracker agent VM image

`scripts/agent-vm-image.sh` turns `deploy/docker/agent-vm.Dockerfile` (unchanged) into a Firecracker
guest: root filesystem, kernel and the pinned Firecracker binaries.

## Build

```sh
CONTAINER_ENGINE=docker OUT=/var/lib/magnet/vm-image VM_IMAGE_VERSION=v1 scripts/agent-vm-image.sh
```

Inputs (environment) and outputs are documented in the script header. Defaults: `IMAGE_SIZE=4G`
(sparse), `OUT=./.agent-vm-image`, `VM_IMAGE_VERSION` = short git sha.

Output:

```
$OUT/<VM_IMAGE_VERSION>/rootfs.ext4     root filesystem, /dev/vda
$OUT/<VM_IMAGE_VERSION>/vmlinux         Firecracker CI kernel 6.1.155 (md5 verified)
$OUT/<VM_IMAGE_VERSION>/manifest.json   version, git sha, sha256 per file, boot_args
$OUT/bin/{firecracker,jailer}           Firecracker v1.17.0 (sha256 verified)
```

Point the runtime at it with `FIRECRACKER_IMAGE_DIR=$OUT` and the image version
`<VM_IMAGE_VERSION>`; the driver reads `<image_dir>/<version>/{rootfs.ext4,vmlinux}`.

Build host needs: a container engine (docker or podman), `fakeroot` unless run as root, `mkfs.ext4`
(e2fsprogs), `curl`, `tar`, `sha256sum`, `md5sum`, network access, and about 4 GiB of temp space.
The rootfs is packed with `mkfs.ext4 -d`, so no loop mount or root is needed.

## Guest layout

Files in `rootfs/` are copied over the exported container filesystem:

- `etc/fstab`: `/dev/vda` is `/`; `/dev/vdb` is mounted ext4 at `/home` with `nofail`.
- `etc/hostname`.

`/dev/vdb` is the per-VM persistent workspace volume. The driver creates and attaches it as the
second drive; it holds the agents' home directories and survives reset, hibernate and archive. No
serial getty is enabled; the kernel console is `ttyS0` (see `boot_args`).

## KVM host prerequisites (to run the image)

- `/dev/kvm` readable and writable by the runtime user (for example membership of group `kvm`).
- The jailer uid/gid configured for the runtime exist, and the runtime can chown the per-VM files to
  them (root, or `CAP_CHOWN`).
- `setfacl` is not needed: snapshots are loaded from files, not through UFFD.
- The cold-tier volume is mounted at `FIRECRACKER_ARCHIVE_DIR`, and an empty marker file
  `.magnet-cold-tier` was created once in its root on that volume, after mounting it. The runtime
  never creates it: it refuses to start without it and refuses archive operations while it is
  missing, so an unmounted mountpoint is never mistaken for an empty cold tier.
- Firecracker and jailer from `$OUT/bin` (or any v1.17.0 build) at the paths the runtime is
  configured with.
