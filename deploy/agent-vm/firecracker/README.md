# Firecracker agent VM image

`scripts/agent-vm-image.sh` turns `deploy/docker/agent-vm.Dockerfile` (unchanged) into a Firecracker
guest: root filesystem, kernel and the pinned Firecracker binaries.

## Build

```sh
CONTAINER_ENGINE=docker KEYSET_ROOT_KEY_PEM=/path/to/root.pem OUT=/var/lib/magnet/vm-image VM_IMAGE_VERSION=v1 scripts/agent-vm-image.sh
```

The build refuses to start (exit 2, before any download or build) without the key-set root public
key, which the VM daemon trusts to verify the key sets it receives. Give one of:

- `KEYSET_ROOT_PUBKEY`: 64 hex characters, the raw 32-byte Ed25519 public key.
- `KEYSET_ROOT_KEY_PEM`: path to the root private key PEM; the script derives the public key with
  `openssl pkey -in "$KEYSET_ROOT_KEY_PEM" -pubout -outform DER | tail -c 32 | od -An -tx1 -v | tr -d ' \n'`
  and only reads the file. `KEYSET_ROOT_PUBKEY` wins when both are set. The dev guard root key that
  `tls-init` writes is `<MAGNET_TLS_DIR>/policy-guard/guard-root-key/root.pem`.

The key is passed as the Dockerfile build arg `KEYSET_ROOT_PUBKEY`, lands in the guest at
`/usr/local/share/magnet/keyset-root.pub` and is recorded as `keyset_root_pubkey` in `manifest.json`.
It must be the public half of the key the Policy Guard signs with (`GUARD_KEYSET_ROOT_KEY_DIR`).

Other inputs (environment) and outputs are documented in the script header. Defaults: `IMAGE_SIZE=4G`
(sparse), `OUT=./.agent-vm-image`, `VM_IMAGE_VERSION` = short git sha.

Output:

```
$OUT/<VM_IMAGE_VERSION>/rootfs.ext4     root filesystem, /dev/vda
$OUT/<VM_IMAGE_VERSION>/vmlinux         Firecracker CI kernel 6.1.155 (sha256 verified)
$OUT/<VM_IMAGE_VERSION>/manifest.json   version, git sha, keyset root public key, sha256 per file, boot_args, digest
$OUT/bin/{firecracker,jailer}           Firecracker v1.17.0 (sha256 verified)
```

Point the runtime at it with `FIRECRACKER_IMAGE_DIR=$OUT` and the image version
`<VM_IMAGE_VERSION>`; the driver reads `<image_dir>/<version>/{rootfs.ext4,vmlinux}`.

Build host needs: a container engine (docker or podman), `fakeroot` unless run as root, `mkfs.ext4`
(e2fsprogs), `curl`, `tar`, `sha256sum`, network access, and about 4 GiB of temp space.
The rootfs is packed with `mkfs.ext4 -d`, so no loop mount or root is needed.

A version is written once. The build stops (exit 1, before any download) when
`$OUT/<VM_IMAGE_VERSION>` exists; `ALLOW_OVERWRITE=1` replaces it, for local dev builds only. A
failed build leaves no version directory behind. `pnpm vm:image` builds the short git sha into
`./.agent-vm-image` with the dev guard key; `pnpm vm:image:dev` rebuilds version `dev` in place,
which is the version the Compose stack boots when `VM_IMAGE_VERSION` is unset.

In a git checkout the build is deterministic as far as `mkfs.ext4` goes: the filesystem UUID and
directory hash seed derive from the commit sha and every timestamp is `SOURCE_DATE_EPOCH` (default:
the commit time; needs e2fsprogs 1.47.1 or later). Two builds of one commit with one key and the
same container image (a cached rebuild) give the same `digest`. A fresh container build is not
bit-for-bit reproducible, so two CI builds of one commit can give different digests.

## Build, publish, install, roll out

The image bakes in the key-set root public key, so each environment has its own image.

1. Build. The `Agent VM image` workflow (`.github/workflows/agent-vm-image.yml`) builds on every
   push to `main` that changes the image's inputs, for `staging` and `prod`, and on manual dispatch
   for one environment. It reads the key from the repository variable `KEYSET_ROOT_PUBKEY_STAGING`
   or `KEYSET_ROOT_PUBKEY_PROD` (64 hex characters; a public key, so a variable, not a secret) and
   fails when it is missing. It pushes `rootfs.ext4` (zstd), `vmlinux` and `manifest.json` as one
   OCI artifact to `ghcr.io/<owner>/magnet-agent-vm-image:<short sha>-<env>`; the version inside is
   the short sha. A local build (`scripts/agent-vm-image.sh`, above) works the same way.
2. Install on the host, into the image dir the runtime mounts (`AGENT_VM_IMAGE_DIR` under Compose):

   ```sh
   oras login ghcr.io   # a token that can read the package
   scripts/agent-vm-image-pull.sh ghcr.io/<owner>/magnet-agent-vm-image:<sha>-<env> /srv/magnet/agent-vm-image
   # or a local build:
   scripts/agent-vm-image-pull.sh "$OUT/<sha>" /srv/magnet/agent-vm-image
   ```

   The script checks each file's sha256 and the digest against `manifest.json`, unpacks into
   a private `<image_dir>/.<version>.XXXXXX` dir (sparse) and renames it to `<image_dir>/<version>`. It never replaces
   an installed version: the same digest is a no-op, a different digest an error. It does not touch
   other versions or `bin/`. It prints `<version> <digest>`. `bin/{firecracker,jailer}` are not in
   the artifact: copy `$OUT/bin` from any build (Firecracker v1.17.0) once per host.

3. Roll out: set `VM_IMAGE_VERSION=<sha>` in the stack's environment (`.env` under Compose; on a
   Komodo-managed host, the stack's environment in Komodo) and redeploy computer-runtime. Host and
   Komodo configuration live outside this repository; nothing here scripts them.
4. Existing VMs move to the new version at safe points: on wake, or while idle once the restart
   checks pass. New VMs boot it at once.
   Files under `agent-vm/` (`open-browser`, `desktop-session.sh`, `vm-daemon.service`) and the
   `vm-daemon` binary are copied into the root filesystem at build time (`deploy/docker/agent-vm.Dockerfile`).
   A change to them reaches a VM only when that VM runs a version built after the change. A VM
   still on the old version keeps the old script, because its system disk is not rewritten until it
   moves. To see which script a VM has, read it in the VM: for the unattended-run message of
   `open-browser` (#537), `grep -c read_page /usr/local/bin/open-browser` prints `2` on an
   image built at or after `72993703` and `0` before it. Check a fix on a VM that is on the new
   version, not on one that has not moved yet.
5. Clean up: an old version directory can be deleted once no VM row references it. List the
   versions still in use with `SELECT DISTINCT image_version FROM computer.vm;`.

## Guest layout

Files in `rootfs/` are copied over the exported container filesystem:

- `etc/fstab`: `/dev/vda` is `/`; `/dev/vdb` is mounted ext4 at `/home` with `nofail`. The shared
  disk (`/dev/vdd`) is not in it: the VM daemon mounts it.
- `etc/hostname`.
- `etc/hosts` maps `localhost` (IPv4 and IPv6) and the guest hostname to loopback. The overlay
  ships it because the container engine mounts its own `/etc/hosts` while building and running
  the image, so the exported file is empty, and the daemon's fake DNS does not answer names
  without a dot.
- `etc/resolv.conf`: `nameserver 127.0.0.1` and `options timeout:1 attempts:2 single-request`. It
  points every lookup at the daemon's fake DNS (see Transparent egress). The overlay ships it because
  the container engine mounts its own `/etc/resolv.conf` while building and running the image.
- `etc/systemd/system/vm-daemon.service.d/transport.conf`: a drop-in for the daemon's unit with
  `Environment=VM_DAEMON_TRANSPORT=vsock` and `Environment=VM_DAEMON_TRANSPARENT=1`. A drop-in rather than `/etc/magnet/vm-daemon.env`: the
  unit reads that file too (`EnvironmentFile=-/etc/magnet/vm-daemon.env`), but `/etc/magnet` belongs
  to the provisioner, and the overlay ships nothing under it. A provisioner `vm-daemon.env` that
  sets `VM_DAEMON_TRANSPORT` overrides the drop-in (systemd gives `EnvironmentFile=` precedence
  over `Environment=`), so never set it to `tcp` on a Firecracker guest.

Each overlay file replaces its counterpart in the exported filesystem.

`/dev/vdb` is the per-VM persistent workspace volume. The driver creates and attaches it as the
second drive; it holds the agents' home directories and survives reset, hibernate and archive. No
serial getty is enabled; the kernel console is `ttyS0` (see `boot_args`).

The guest clock is set by computer-runtime on every wake (start, reset, resume, restore), through the
VM daemon's `SetClock`: a guest restored from a snapshot resumes at the snapshot's time otherwise.

`/dev/vda` is the writable system disk, a copy of the image rootfs. A cold boot keeps it or replaces
it as `services/computer-runtime/README.md` (Per-VM layout, System disk) describes. Changes made to
it persist until the image changes or a reset replaces it. `/shared` and its sync state are not on it.

`/dev/vdd` is the per-VM shared disk, an ext4 labelled `magnet-shared`, attached as the fourth drive
after the system disk, the workspace volume and the config drive. The VM daemon (told the device by
`VM_DAEMON_SHARED_DISK` in its env file on the config drive) verifies the label and mounts it at
`/var/lib/magnet/shared-disk`; the shared files are in `files` there, `/shared` is a bind mount of
it, and the sync state is in `state`. The disk survives reset, a fresh system disk, an image change
and archive. The driver creates it on a cold boot when it is missing, sized by
`FIRECRACKER_SHARED_GIB` (default 10) and grown, never shrunk, when the setting is larger. Every
cold boot checks it with `e2fsck`; a disk that fails is moved to `shared.ext4.corrupt` and replaced
by an empty one, and the daemon pulls the files back from the server. An existing VM's first boot
gives it an empty shared disk; its files that never synced to the server are not carried over. If
the daemon cannot verify or mount the disk, the sync does not start and `/shared` is not provided.
An image from before the disk ignores the variable and keeps `/shared` on the system disk.

### Upgrading from images before Set 8

Images before Set 8 gave the guest an `eth0` on a host tap. A VM hibernated on such an image has
that device in its snapshot, and the snapshot cannot be restored on this runtime: the tap is gone,
and Firecracker refuses a snapshot whose devices are not all present. Reset each such VM once; that
is a cold boot of the current image, and `/home` (on `/dev/vdb`) and the shared disk (`/dev/vdd`) are
kept. The system disk is replaced. VMs
hibernated on a Set 8 image restore as usual.

## Network

The guest has no network interface: no tap, no `eth0`, no address, no route. With the jailer
(`FIRECRACKER_NETWORK=true`, the default) each VMM also runs in its own empty network namespace.
Every path in or out of the VM is one of four vsock ports, pinned in
`services/vm-daemon/src/vsock.rs` and `services/computer-runtime/src/driver/transport.rs`.
The host relays each guest-to-host port to one fixed target; a port without a target has no relay,
and the guest's connection to it fails.

| Port | Direction                      | Carries                                                                                                | Host target                                                                                                   |
| ---- | ------------------------------ | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| 4231 | runtime -> daemon              | gRPC over mTLS: `vmdaemon.v1.Desktop` (including the live view) and `guard.v1.KeyDistribution`         | none; the runtime connects through the VM's vsock device (`run/vsock.sock`)                                   |
| 4241 | daemon -> runtime              | gRPC over mTLS: the `/shared` sync RPCs                                                                | the runtime's own `127.0.0.1:<GRPC_PORT>` (not configurable)                                                  |
| 4212 | agent desktops -> Egress Proxy | plain HTTP forward proxy; the desktops' `HTTP_PROXY` is `127.0.0.1:3128`, which the daemon relays here | `FIRECRACKER_EGRESS_PROXY_ADDR` (`host:port`); unset means no relay and no egress                             |
| 4243 | daemon -> object store         | the presigned `/shared` URLs; TLS end to end when the URL is `https`                                   | `FIRECRACKER_OBJECT_STORE_ADDR`, else the host and port of `SHARED_FILES_S3_ENDPOINT`; neither means no relay |

Host side, each relayed port is a unix socket `<vm run dir>/vsock.sock_<port>`, bound before the
VMM starts and released with the VM's other sockets; it carries at most 64 connections at once.
Guest side, `VM_DAEMON_TRANSPORT=vsock` (the drop-in above) puts the daemon's gRPC server on vsock
port 4231, its sync on host port 4241, its object-store relay on host port 4243 and its egress relay
on host port 4212; `services/vm-daemon/README.md` has the details.

### Transparent egress

`VM_DAEMON_TRANSPARENT=1` (set by the drop-in, and only on this transport; the container image never
sets it) makes the daemon capture traffic from programs that ignore `HTTP_PROXY`. The NIC-less guest
stays vsock-only. The image ships `iptables` (legacy backend; the guest kernel has no nf_tables)
and `iproute2`.

- DNS: `/etc/resolv.conf` points at `127.0.0.1`. The daemon answers on `127.0.0.1:53` with a fake
  address per name.
- Redirect: TCP to a fake address is redirected to the daemon's listener on `127.0.0.1:3129`, which
  recovers the name and sends `CONNECT` for it to the Egress Proxy over vsock port 4212.
- Fail open: if the route, rule or redirect setup fails, the daemon logs the failure and keeps the
  explicit-proxy behaviour (`HTTP_PROXY` on `127.0.0.1:3128`). It does not exit.
- Switch: remove `VM_DAEMON_TRANSPARENT=1` from the drop-in (or leave it unset) to run with the
  explicit proxy only. The runtime's `FIRECRACKER_*`
  variables are in `services/computer-runtime/README.md`.

## KVM host prerequisites (to run the image)

- `/dev/kvm` readable and writable by the runtime user (for example membership of group `kvm`).
- The jailer uid/gid configured for the runtime exist, and the runtime can chown the per-VM files to
  them (root, or `CAP_CHOWN`).
- `setfacl` is not needed: snapshots are loaded from files, not through UFFD.
- The cold-tier volume is mounted at `FIRECRACKER_ARCHIVE_DIR`, and an empty marker file
  `.magnet-cold-tier` was created once in its root on that volume, after mounting it. The runtime
  never creates it: it refuses to start without it and refuses archive operations while it is
  missing, so an unmounted mountpoint is never mistaken for an empty cold tier.
- [ ] The disk or volume behind `FIRECRACKER_STATE_DIR` and the one behind `FIRECRACKER_ARCHIVE_DIR`
      are encrypted at rest (for example LUKS). Snapshots and archives hold guest memory unencrypted,
      including browser sessions and the VM's 30-day key, and the runtime cannot check this. Only an
      operator can.
- [ ] The cold-tier volume is not in any backup (`deploy/backup/backup.sh` skips
      `computer-runtime-cold-tier`). Backups of `computer-runtime-state` can hold guest memory from
      local snapshots: keep them encrypted and erase them per account.
- [ ] The host is a single self-hosted server. No hosted, multi-tenant or cloud deployment may run
      until #11 ships with C11-2 and C11-3. Account erasure does not delete VM files yet:
      `EraseUserComputers` (#173) exists, but the erasure worker that must call it is not built
      (#171). Erase them by hand.
- Firecracker and jailer from `$OUT/bin` (or any v1.17.0 build) at the paths the runtime is
  configured with.
