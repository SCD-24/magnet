# computer-runtime

Rust gRPC service (`computer.v1.Computer`, `proto/computer/v1/computer.proto`) that owns Computer VM
lifecycle, the input lock, the desktop stream, action execution and the agent-facing shared-file RPCs.
Every call is mTLS; the caller's SPIFFE id (`spiffe://magnet.local/<workload>`) is checked per RPC:
`/platform-api` and `/agent-runtime` for lifecycle, settings read, control and stream
(`UpdateComputerSettings` and `RestartToApply` answer `/platform-api` only: the step-up check for
`root_enabled` lives there, so no other caller may save settings); `/agent-worker` for
`ExecuteComputerAction`, `ExecuteFileAction` and `EraseUserComputers`; `/vm/<vm_id>` for the shared-file RPCs. Anyone else
gets `PERMISSION_DENIED` (`caller_not_allowed`).

The runtime also hosts `guard.v1.KeyDistribution` on the same listener. The Policy Guard pushes its
public execution-token keys there (`COMPUTER_KEYS_URL` on the guard side); any other caller gets
`PERMISSION_DENIED`. The key set starts empty, which fails closed.

## Lifecycle

`EnsureRunning`, `GetStatus`, `Sleep` and `Reset` take `(user_id, agent_id)`. The state machine is
STARTING, RUNNING, PAUSED, HIBERNATED, ARCHIVED, FAILED (`machine.rs`; `lifecycle/*` drives it:
`state.rs` holds start, wake, sleep and reset). The idle loop (`idle.rs`) pauses a RUNNING VM after
10 min, hibernates after 2 h and archives after 30 days of idleness. It also retires a FAILED VM
`archive_after` after its failure: retiring stops the VMM, then archives the workspace volume (and
any snapshot) to cold storage, leaving the VM ARCHIVED.

`EnsureRunning` wakes an ARCHIVED VM through the driver's `restore_archived`: the volume (and
snapshot, if one was archived) comes back from cold storage, then the VM restores the snapshot or,
without one, cold-boots from the image with the restored volume. `GetStatus` reports the restore
path `COLD` for it. `Reset` from ARCHIVED stays legal and keeps the workspace volume. A wake from
ARCHIVED that fails, passes its deadline or loses its lease leaves the VM ARCHIVED (its volume is
still in cold storage) and releases the claim. An ARCHIVED VM with nothing in cold storage (one
archived without a driver call, by an older release) answers `FAILED_PRECONDITION`
(`vm_archive_missing`) and stays ARCHIVED; `Reset` brings it back.

A restore (local or from cold storage) that cold-boots instead of loading the snapshot, for any
`ColdBootReason` (no snapshot, snapshot refused or rejected, failed resume after the snapshot was
consumed, owner mismatch, and the routine `identity_renewal`), appends one `computer.restore_fell_back`
event (migration 0340; trust `system`, source `computer-runtime`; payload `vm_id`, `reason` (the
`ColdBootReason` name), `kind` (`shared` or `isolated`) and `agent_id` (the VM's agent, null if and only
if shared), never a message or a path) once the VM's programs are forgotten. The reader tells the
routine renewal from an unexpected loss (`ColdBootReason::is_fallback`) by the reason. It is the audit
record of the lost guest memory and the contract of the user notice. A failed append is logged and never
fails the wake. The event is not in `runtime_subscriber_read`: the subscriber that reads it adds it there.

`Sleep` never archives. It moves one step, RUNNING to PAUSED or PAUSED to HIBERNATED, and answers
`FAILED_PRECONDITION` from HIBERNATED. Only the idle loop archives, because an archived wake is a
slow cold-storage fetch that the caller of `Sleep` did not ask for.

`GetStatus` returns the VM state, restore path, `eta_seconds`, the live `shared_enabled`, and the
agent's input lock (`lock`, `lock_version`; `AGENT` at version 0 when it never changed).

## VM driver

`VM_DRIVER` selects the driver (`driver/`). `fake` is the default: an in-memory driver for tests and
local development that starts no VM. `firecracker` runs real microVMs and is configured by the
`FIRECRACKER_*` variables below (ignored when the driver is `fake`). The driver is built at startup:
a host that fails its checks (binaries not executable, `/dev/kvm` not usable read-write, image or
archive directory missing, cold-tier marker missing) stops the service.

Under Docker Compose the real driver is the dev default (`VM_DRIVER=${VM_DRIVER:-firecracker}`): the
container is privileged (it needs `/dev/kvm`), built from the `computer-runtime-firecracker` image
target, and mounts the VM image read-only at `/opt/agent-vm` from `AGENT_VM_IMAGE_DIR` (default
`.agent-vm-image/`). Build that image once with `pnpm vm:image:dev` (version `dev`, matching the
default `VM_IMAGE_VERSION`). The state and archive directories are separate named volumes; the
one-shot `computer-cold-tier-init` creates the cold-tier marker before the runtime starts, and
`tls-init` issues the `vm-issuer` intermediate CA (`VM_ISSUER_CA_*`). On a host without KVM set
`VM_DRIVER=fake` and `COMPUTER_VMS_AVAILABLE=false` in `.env` (the latter stops platform-api and agent-runtime offering computer tools against a fake desktop); the fake ignores the `FIRECRACKER_*` and `VM_ISSUER_CA_*` settings.

The Firecracker driver (`driver/firecracker/`):

- **Jailer.** With `FIRECRACKER_JAILER_BIN`, each Firecracker process runs under the jailer
  (chroot, dropped to `FIRECRACKER_JAILER_UID`/`_GID`). Without it, Firecracker runs plain.
- **Per-VM layout.** Everything a VM owns on the host is under
  `<FIRECRACKER_STATE_DIR>/<firecracker binary name>/<vm_id>/root`, which is also the jailer's
  chroot root, so file paths are identical across boots and restores. It holds `rootfs.ext4` (the
  system disk, a sparse copy of the image rootfs), `rootfs.image` (the digest of that image),
  `vmlinux` (a copy of the image kernel), `workspace.ext4` and `volume-id` (the workspace
  volume), `shared.ext4` (the shared disk; `shared.ext4.corrupt` holds one that failed its check),
  `config.ext4` (the config drive; `config.d/` while it is built), `identity-expiry` (its
  leaf's notAfter, in Unix seconds), `snapshot/{vmstate,mem}`, and `run/` (API socket, vsock socket and its relay sockets,
  pidfile, log). Images are read from `<FIRECRACKER_IMAGE_DIR>/<image_version>/{rootfs.ext4,vmlinux}`.
- **System disk.** A cold boot keeps `rootfs.ext4` only when a fresh disk is not asked for, the disk
  exists, `rootfs.image` equals the current image digest, and `e2fsck -f -p` passes on the disk.
  Otherwise it deletes the disk and marker, sparse-copies the image rootfs, and writes the digest to
  `rootfs.image` (temp file, then rename) after the copy. An image with no digest always gets a fresh
  copy and no marker. The flag `computer.vm.fresh_root_next` asks for a fresh disk. The Reset RPC
  and any failure that marks the VM FAILED, except `vmm_lost`, set it. A cold boot that ends RUNNING
  clears it; a failed boot leaves it set. Identity renewal, RestartToApply, first provision, the
  cold-boot fallback of a refused snapshot restore and archive restore do not set it. A changed image
  is caught by the marker. Changes made as root inside the VM (`exec_root` and package installs)
  persist across restarts and identity renewals until the image changes or a fresh disk is asked
  for. `/shared` and its sync state are not on the system disk: they live on the shared disk (see
  Shared disk), so replacing the system disk (Reset, a restart onto a fresh disk, an image change)
  does not touch them. The archive removes the local disk; a missing disk gets a fresh copy.
- **Shared disk.** `shared.ext4` is a sparse ext4 labelled `magnet-shared`, attached as the fourth
  drive, id `shared` (`/dev/vdd`), after the system disk, the workspace volume and the config drive.
  The guest's daemon mounts it at `/var/lib/magnet/shared-disk` and keeps the shared files there
  (`files`, of which `/shared` is a bind mount) and the sync state (`state`). It is never replaced
  by a reset, a fresh system disk or an image change. Its size is `FIRECRACKER_SHARED_GIB`, the same
  for every VM. A cold boot creates it when it is missing (first start, an existing VM's first boot,
  an archive restored without one) and grows a smaller one to the setting; it never shrinks. A
  restore from a snapshot never creates, grows or replaces it, and refuses a snapshot that names
  the disk while the file is missing (reset the VM). Every cold boot runs `e2fsck` on it. When the
  check fails (exit code 4 or more) the file is moved to `shared.ext4.corrupt` (replacing an older
  one), a fresh labelled disk is created and a warning is logged. The sync state is on the same
  disk and the server is the source of truth, so the guest pulls the files back from the server.
  Files an existing VM held before this disk that never synced to the server are not carried over:
  its shared disk starts empty and fills from the server. If the guest cannot verify the label or
  mount the disk, the sync does not start and `/shared` is not provided. The guest reads the disk
  from `VM_DAEMON_SHARED_DISK`, which an image from before the disk ignores; no image is rolled out
  by the disk itself.
- **Workspace volume.** Each VM has one persistent sparse ext4 volume of `FIRECRACKER_WORKSPACE_GIB`,
  created on the first start (with the host's `mkfs.ext4`) and attached as the second drive (`/dev/vdb`, mounted at `/home`).
  It survives pause, hibernate, restore, reset and archive. A cold boot of an isolated VM with a
  larger stored size grows it offline (`e2fsck -f -p`, extend the file, `resize2fs`), bounded by
  `GROW_TIMEOUT` (less when `VM_CLAIM_TIMEOUT_SECS` is short, so the grow fails as a grow before
  the lease drops the boot) and finished on the next boot after a crash; it never shrinks.
  A cold boot of a shared VM grows a volume below `FIRECRACKER_WORKSPACE_GIB` to it, best effort:
  a grow that fails is logged and the VM boots on the volume as it is. A snapshot restore never
  resizes.
- **Guest identity.** Every cold boot (start, reset) mints a new leaf certificate with a new key,
  signed by the issuer CA (`VM_ISSUER_CA_CERT`, `VM_ISSUER_CA_KEY`): SAN URI
  `spiffe://magnet.local/vm/<vm_id>`, SAN DNS `vm-daemon` (the default `VM_DAEMON_TLS_DOMAIN`),
  server and client auth, valid for 30 days. A restore mints nothing: the VM daemon loads its
  certificate once, at boot, and a restored guest resumes that process from memory. It goes on `config.ext4`, a small ext4 built with the
  host's `mkfs.ext4 -d` from a staging directory inside the VM root (removed once built, so the key
  never leaves the VM root) and attached read-only as the third drive, id `config` (`/dev/vdc`,
  mounted at `/etc/magnet`). Its root holds `vm-daemon.env` (setting `VM_DAEMON_TLS_CERT`,
  `_KEY` and `_BUNDLE` to the files below under `/etc/magnet`, `VM_DAEMON_USER_ID` and
  `VM_DAEMON_VM_ID` to the VM's owner and id, which turn on the guest's `/shared` sync,
  `VM_DAEMON_SHARED_DISK` to `/dev/vdd`, the shared disk holding `/shared` and its sync state, and,
  for an isolated VM only, `VM_DAEMON_SYNC_AGENT_ID` to its agent; an id that is empty or not ASCII
  letters and digits fails the cold boot), `tls.crt`, `tls.key` (mode 0600)
  and `bundle.pem` (a copy of `COMPUTER_TLS_BUNDLE`). The image is mode 0600 and, with the jailer,
  owned by the jailer uid like the other drives. The cold boot records the leaf's notAfter in
  `identity-expiry`; a restore loads the snapshot over `config.ext4` as it is. When the recorded
  expiry is past or less than 2 days away, or there is no record (a VM booted before records
  existed), a restore (local or from cold storage) does not load the snapshot: it cold-boots the
  VM instead, as a reset does, keeping the workspace volume and dropping the guest's memory state,
  and logs the reason. A RUNNING or PAUSED VM in that state is reset the next time it is ensured
  (`EnsureRunning`, an action, or opening a stream). A snapshot whose `vmstate` does not
  name `config.ext4` (taken before the drive existed), or whose `config.ext4` is gone, is refused
  before any VMM is launched and kept; reset the VM, which cold-boots it with the drive and keeps
  the workspace volume.
- **Snapshots.** Hibernate pauses the VM, writes a full snapshot (`vmstate` and `mem`) into
  `snapshot/`, then kills the VMM and releases its network. Restore loads the snapshot, moves it to
  `snapshot.consumed/` before the call returns (if that fails, the new VMM is killed), and deletes
  it once the VM runs; a consumed snapshot is never restored, reported or archived again. Reset kills the VMM, drops the snapshot and the rootfs copy, and boots from
  the image again, keeping the workspace volume.
- **Image digest and target image.** `scripts/agent-vm-image.sh` writes a `digest` into each image's
  `manifest.json`: a sha256 over the hashes of `rootfs.ext4` and `vmlinux`, new on every build even
  when the version directory (`dev`) is reused. `VM_IMAGE_VERSION` names the target image. Every
  cold boot (start, reset, restart, a wake that resets) boots the target and records its version
  and digest on the VM row (`computer.vm.image_version`, `computer.vm.image_digest`). A VM is off
  target when its recorded version is not `VM_IMAGE_VERSION`, or its recorded digest is not the
  digest of `<FIRECRACKER_IMAGE_DIR>/<VM_IMAGE_VERSION>/manifest.json` now (the version was
  rebuilt in place). A VM off target moves onto the target only at a safe point, logged with its
  recorded version and digest and the target:
  - A PAUSED, HIBERNATED or ARCHIVED VM is reset at its next wake (`EnsureRunning`, an action, or
    opening a stream) instead of resumed or restored: a cold boot from the target that keeps the
    workspace volume and drops any snapshot.
  - A RUNNING VM is never reset because it is used. The idle loop moves it once it has been
    inactive for 60 s and a restart would hurt no work on it: no agent on it has its input held or
    an unfinished task, and no programs run on it (the checks of `RestartToApply`). A VM with a
    live view (`OpenStream`) open on any of its desktops is not moved until the view closes. Until
    then it keeps running on its image.
  - `RestartToApply`, `RestartSharedComputer` and `Reset` move it at once (they cold-boot).

  A VM on the target version with no recorded digest (booted before digests were recorded, or
  from an image without one) is off target once the target has a digest. A target with no
  `digest`, or a manifest that cannot be parsed (logged as a warning), never makes a VM on the
  target version off target. With the Firecracker driver, the runtime refuses to start unless the
  target's `manifest.json` exists and records a digest. A cold boot of the target replaces the
  system disk whenever its digest differs from the disk's marker (see `rootfs.image` above);
  `/home` and the shared disk are kept, and approved packages are reinstalled.

- **Rolling out a new image.** Install the new version directory under `FIRECRACKER_IMAGE_DIR`,
  set `VM_IMAGE_VERSION` to it, and deploy. Idle and sleeping VMs move on their own, as above.
  One idle scan cold-boots at most 5 running VMs onto the target (failed boots count; VMs skipped
  by their checks do not), so pauses, hibernations, archives and the program sweep keep running
  during a rollout; the rest move on later scans. At
  startup the runtime logs one line, `vms per image version`, with the VM count of each version
  and how many VMs are on the target version and on other versions. With the Firecracker driver it
  also warns, naming the version and its VM count, for each other version whose
  `<FIRECRACKER_IMAGE_DIR>/<version>/manifest.json` is missing; a failed count is logged and does
  not stop startup. An old version directory can be deleted once
  `SELECT DISTINCT image_version FROM computer.vm` no longer lists it (the startup line no longer
  names it).
- **Archive directory.** `FIRECRACKER_ARCHIVE_DIR` is a directory on a cold-tier volume, outside
  `FIRECRACKER_STATE_DIR`. Archive requires that no VMM runs. It copies the workspace volume, the
  volume id, the shared disk whenever it exists (with or without a snapshot) and any snapshot (with
  the rootfs copy it runs on) into a temporary directory
  `<archive_dir>/<vm_id>.tmp-<ulid>/`, fsyncs them, writes `manifest.json` last, renames the
  directory to `<archive_dir>/<vm_id>/`, and only then deletes the local copies. An archive is
  complete only once its manifest exists. The manifest records the shared disk under `shared_disk`
  (`{"len": <bytes>}`, or null when there is none), not in `files`. Restore copies the files back,
  including the shared disk, verifies them against the manifest, and deletes the archive only after
  the VM is up. An archive without a shared disk restores, and the next cold boot creates a fresh one. While a local workspace volume
  exists it is authoritative, so a leftover archive never overwrites it. Cold storage is a plain
  directory; tiering to object storage is not built.
  **Guest memory is stored unencrypted.** A snapshot (`mem`) and an archive made from one hold the
  guest's RAM as it was: browser sessions and the VM's 30-day key included. The runtime does not
  encrypt them. The disk or volume behind `FIRECRACKER_STATE_DIR` and the one behind
  `FIRECRACKER_ARCHIVE_DIR` must be encrypted at rest by the operator; the runtime cannot check it.
  See "Deployment limits" below.
- **Cold-tier marker.** The operator creates an empty file `.magnet-cold-tier` once in
  `FIRECRACKER_ARCHIVE_DIR` on the mounted cold-tier volume; the runtime never creates it.
  Startup fails without it, and every operation that reads or writes the archive directory
  (archive, restore from archive, deleting an archive, and a boot deciding whether to fetch the
  volume back or create a new one) fails with `cold tier unavailable` instead; a start or reset of
  a VM with a local volume does not need it. So an unmounted
  mountpoint never reads as "nothing archived": no empty volume is created in place of an
  archived one, and no archive is written over.
  The cold-tier volume must **not be backed up**: `deploy/backup/backup.sh` leaves
  `computer-runtime-cold-tier` out on purpose, and any other backup tool must too. Its archives can
  hold unencrypted guest memory, and a backup copy would outlive the erasure of the VM.
- **Network.** The guest never has a network interface: no tap, no `eth0`, no address, no route.
  With `FIRECRACKER_NETWORK` true (the default; needs the jailer), each jailed VMM runs in its own
  empty network namespace `mgn-<vm_id lowercased>`, deleted when the VMM is stopped or killed.
  `false` runs the VMM in the host's namespace; the guest is unchanged. Every path in or out of
  the VM is one of the vsock ports below.
- **Abandoned calls and errors.** Every operation holds a guard on its VM. If the call is
  abandoned (its future is dropped, for example when the lease deadline passes or the claim is
  lost), the guard kills the VMM the call was driving (without waiting) and removes its partial
  files. It keeps that VMM's pidfile, sockets and network, since the VMM may still be exiting: the
  next operation on the VM kills and waits for it, then releases them. A call that returns an ordinary error leaves a running VM as it was: `pause`,
  `resume` and a failed `hibernate` snapshot keep the VMM running or paused, and `archive` and
  `restore_archived` keep the local files and remove only their partial copies. Only a VMM that
  `start`, `restore`, `reset` or `restore_archived` spawned but could not bring up is killed on
  error, so the VM ends with no VMM, as before the call. A restore loads the snapshot paused,
  moves it aside and only then resumes the guest, so no step after the guest runs can fail it;
  a failed resume leaves the VM without a VMM or snapshot, its volume as hibernated, for a
  cold boot (reset). Once the guest runs, the VMM is registered before any cleanup (deleting the consumed snapshot or the archive copy); a cleanup
  that fails then is logged and the call succeeds. Operations on one VM never overlap.
- **Adoption on restart.** At startup the driver walks the state directory. The pidfile is
  writable by the jailed VMM and pids are reused, so its pid counts as the VM's VMM only if
  `/proc/<pid>/root` resolves to the VM's chroot root, compared by device and inode (jailed; the
  jailer pivots into its own mount namespace, so the link reads as `/` from the host) or its command line passes the VM's own
  API socket to `--api-sock` (unjailed). Such a VMM that answers its API as running or paused
  is adopted and keeps running, bound to its start time (`/proc/<pid>/stat` field 22); one that
  does not answer is killed. A pidfile naming any other process is not trusted: that process is
  never signalled and the VMM counts as gone. Before every signal to an adopted VMM the root (or
  command line) and start time are checked again; on a mismatch it is not signalled and counts
  as gone. Unless adopted, the VM's sockets, pidfile and network are removed. A VMM found
  paused beside a restorable snapshot never ran from it and is killed, the VM staying
  hibernated. Reading `/proc/<pid>/root` of the jailed VMM needs ptrace access: run the runtime
  with `CAP_SYS_PTRACE` (or as real root). Without it, or on any `/proc` error other than "no
  such process", the pidfile's process cannot be identified: it is not adopted, signalled or
  cleaned up after, and the VM's `start`, `restore`, `reset`, `restore_archived` and `stop`
  fail until it is gone.
- **Vsock.** Each VM has a vsock device whose host socket is `run/vsock.sock`. The port numbers
  are the contract with the VM daemon (`driver/transport.rs`, `services/vm-daemon/src/vsock.rs`);
  nothing else is open. The host side is behind `GuestTransport` / `GuestListener`
  (`driver/transport.rs`, rules in its module docs); Firecracker's "hybrid vsock" unix sockets are
  its one implementation (`driver/firecracker/transport.rs`). The relay and the daemon dial use
  only the traits. `driver/transport_contract.rs` is the suite every transport must pass.
  - _Host to guest._ The runtime dials the VM daemon's gRPC server (`Desktop`, including the live
    view, and `KeyDistribution`; mTLS as before) on guest port 4231 by connecting to
    `run/vsock.sock` and asking Firecracker for the port (`CONNECT 4231`). With
    `VM_DRIVER=firecracker` this is the only path to the daemon: `VM_DAEMON_URL_TEMPLATE` is
    ignored, with a warning.
  - _Daemon connections._ `EnsureDesktop`, `SetControl`, the key push and `AgentInput` share one
    kept connection per VM, so consecutive actions on a running VM dial once (at most 256 kept,
    each dropped after 10 minutes unused). Every other call (`StopDesktop`, the live view, the
    readiness probe, package and program calls) dials its own. Each dial checks the vsock
    socket first. A kept connection never reconnects by itself: once lost, every call on it fails,
    and the runtime drops it and dials anew. The lifecycle drops a VM's kept connection whenever
    its guest is replaced or stops running: at every start, reset, resume, restore and restore
    from cold storage, at every pause, hibernate, archive and retire, at every delete, and when it
    fails the VM `vmm_lost`. A call that fails in transport drops the connection; `EnsureDesktop`,
    `SetControl` and the key push are then repeated once on a fresh dial when the failed connection
    was a kept one. `AgentInput` is never repeated: it may have landed, and its failure is the answer. Whether a
    VM is off target compares its recorded image digest with the target image's digest on disk
    read at most once a minute per VM, and again after the VM's guest was replaced or stopped, so
    an image rebuilt under a running VM is noticed within a minute.
  - _Guest to host._ A guest connection to host port `P` makes Firecracker connect to
    `run/vsock.sock_P`, where a relay (`driver/relay.rs`, listening through `driver/firecracker/transport.rs`) copies it to that port's one
    fixed `host:port`. The relays are bound before the VMM starts and released with the VM's other
    sockets; when jailed, each socket belongs to the jailer uid with mode 0600. A port without a
    target has no relay, so the guest's connection fails. Each port carries at most 64 connections
    per VM; a target that does not accept within 5 s closes the connection.
    A relay closes the connection on the first EOF, error or failed write on either side, and
    closes both ends: a guest that shuts down its write half does not leave the target
    connection open (a keep-alive target would otherwise keep it, and the cap, forever).
    On 4212 only, the relay dials the target over mTLS: it presents this service's
    `COMPUTER_TLS_*` certificate and checks that the server chains to the bundle, carries the host
    part of the target address as its name, and has the SPIFFE workload `/egress-proxy`. A refused
    or plain target, another identity, or a handshake not finished within 5 s closes the guest
    connection with a warning and no byte sent. Inside that TLS and before any guest byte, the
    relay writes one line. It is `MAGNET-VM 2 <vm_id> <user_id>\r\n` when the VM's owner file holds
    a valid owner id, else `MAGNET-VM 1 <vm_id>\r\n` (logged, never an error). The Egress Proxy uses
    the user id to pick which of that user's secrets to inject. The line carries no proof of its
    own: the proxy accepts only the `/computer-runtime` workload on that listener and trusts the
    line for that reason. Boot, restore and adoption all bind the same relay. Ports 4241 and 4243
    stay plain TCP at the relay and get no such line. In the Compose deploy
    `FIRECRACKER_EGRESS_PROXY_ADDR` targets `egress-proxy:4213`, the Egress Proxy's dedicated VM
    listener, which is not published.

  | Host port | Target                                                              | Carries                                                                         |
  | --------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
  | 4241      | the runtime's own `127.0.0.1:<GRPC_PORT>`; not configurable         | the VM daemon's `/shared` sync RPCs (mTLS)                                      |
  | 4212      | `FIRECRACKER_EGRESS_PROXY_ADDR`; unset means no relay and no egress | the agent desktops' proxy traffic (HTTP forward proxy, over mTLS to the target) |
  | 4243      | `COMPUTER_VM_CA_CERT`                                               | unset                                                                           | Absolute path of a PEM file holding exactly one CA certificate (no key), staged on each guest's config drive so the guest can trust the Egress Proxy's interception CA; unset stages nothing; a missing, unreadable or non-certificate file is a startup error |

| `FIRECRACKER_OBJECT_STORE_ADDR`, else the host and port of `SHARED_FILES_S3_PUBLIC_ENDPOINT`, else of `SHARED_FILES_S3_ENDPOINT`; none means no relay | the VM daemon's presigned `/shared` URLs (TLS end to end when `https`) |

- **Egress.** The agent desktops have no network of their own: inside the guest their
  `HTTP_PROXY` is the daemon's loopback relay to host port 4212, so their HTTP traffic reaches
  the Egress Proxy and nothing else; without `FIRECRACKER_EGRESS_PROXY_ADDR` they have no egress.
  The VM daemon keeps its direct path to the object store for the `/shared` bytes, declared as
  host port 4243 and narrowed to the one address above; moving those bytes over the runtime's
  gRPC is a later set. Chromium's `--proxy-server` flag and `CONNECT` handling are Set 9.

Build the image with `scripts/agent-vm-image.sh`. It derives the rootfs from
`deploy/docker/agent-vm.Dockerfile` (unchanged), fetches the checksum-pinned guest kernel and
Firecracker v1.17.0 with the jailer, and writes `$OUT/<VM_IMAGE_VERSION>/{rootfs.ext4,vmlinux,
manifest.json}` and `$OUT/bin/{firecracker,jailer}`. Set `FIRECRACKER_IMAGE_DIR=$OUT` and
`VM_IMAGE_VERSION=<VM_IMAGE_VERSION>` to use it. Inputs, outputs and host prerequisites are in
`deploy/agent-vm/firecracker/README.md`.

The driver contract suite runs against the fake in `tests/integration/driver_fake.rs`. The same suite runs
against real Firecracker VMs in `tests/driver_firecracker.rs`, which is built only with the
`firecracker-it` feature and fails (never skips) when `/dev/kvm` or the image is missing. It also checks
the cold-boot fallback, markers in the guest and wake times; those need the image's key-set root key, so
follow the [runbook](../../docs/runbooks/firecracker-kvm-suite.md):

```sh
FIRECRACKER_IT_BIN=/path/firecracker FIRECRACKER_IT_IMAGE_DIR=$OUT FIRECRACKER_IT_IMAGE=v1 \
  cargo test -p computer-runtime --features firecracker-it --test driver_firecracker -- --test-threads=1
```

Keep `--test-threads=1`: parallel 4 GiB guests can use up the host's memory.

| Variable                                                 | Meaning                                                                           |
| -------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `FIRECRACKER_IT_BIN`                                     | Required: absolute path of `firecracker`                                          |
| `FIRECRACKER_IT_IMAGE_DIR`                               | Required: directory holding `<image>/vmlinux` and `<image>/rootfs.ext4`           |
| `FIRECRACKER_IT_IMAGE`                                   | Required: image version the VMs boot                                              |
| `FIRECRACKER_IT_JAILER`                                  | Optional: absolute path of `jailer`; set runs jailed with networking (needs root) |
| `FIRECRACKER_IT_JAILER_UID`, `FIRECRACKER_IT_JAILER_GID` | Required with the jailer: uid and gid Firecracker drops to                        |
| `FIRECRACKER_IT_MEM_MIB`                                 | Optional, 256: guest memory per VM, except in the marker and timing tests         |
| `FIRECRACKER_IT_GUEST_MEM_MIB`                           | Optional, 4096: guest memory per VM in the marker and timing tests                |
| `FIRECRACKER_IT_BOOT_ARGS`                               | Optional: kernel command line, default the driver's                               |

Each case uses fresh state and archive directories under `TMPDIR` (a path of at most 22 bytes) and a
1 GiB volume, with one vCPU, or two in the marker and timing tests.

## Actions

`ExecuteComputerAction` first verifies the Policy Guard's action token against the keys the guard
published (`UNAVAILABLE` `token_keys_unavailable` while there are none): it must be signed for exactly
this user, agent, task, request, decision, tool_ref and recomputed Action Hash (`token_missing`,
`token_invalid`, `token_mismatch`), and its expiry is judged when the call arrives. It then reads the
input lock and claims the decision in one transaction that first takes the decision's advisory lock,
the same one the guard's supersede of an expired ALLOW takes, so the two never interleave. The claim
reads only whether the decision exists for the user (`decision_not_found`) and was superseded, and the
execution ledger: a superseded decision or an expired token is `decision_expired`, a decision with a
started, executed or failed execution is `decision_used` (a released one is judged like a fresh one),
and a user-held lock from the earlier read refuses too. It wakes the VM and desktop itself, then forwards the
input to the VM daemon, which checks the lock again. A refusal at the claim appends
`computer.action_refused`; after a claim the call appends `computer.action_executed`, or
`computer.action_refused` with reason `execution_failed` (never the arguments). A temporary failure
(`UNAVAILABLE`) while waking the VM or desktop, before the input is sent, instead releases the claim
with reason `execution_retryable`, so the same request may retry. When the end of an execution cannot
be recorded, the call answers `INTERNAL` (`audit_not_recorded`), never success. Checks before the claim
append nothing: `PERMISSION_DENIED`, a non-ULID id, `arguments_not_canonical_json`,
`unsupported_action`, the `token_*` refusals, `actions_unavailable` and `files_unavailable`. A replay
of an executed decision is answered from the record whatever the token's expiry, and appends nothing
either. The token is never logged or stored. `ExecuteFileAction` is described below.

`run_job` starts a named command that runs to completion in the background for at most its `minutes`.
It needs the desktop and the input lock like `start_program` and is tracked as a program of the agent,
but it is never started again after a cold boot. The VM stays awake until 120 seconds past the job's
minutes, or until the job has ended. Minutes above `RUN_JOB_MAX_MINUTES` answer `INVALID_ARGUMENT`
(`run_job_minutes_out_of_range`) before any wake or claim. `exec` takes the options `cwd` (a folder
under `~/`), `safe` (a sandboxed run) and `net` (network access to the package registries), which reach
the VM daemon as three more arguments after the command and timeout. A home input, a `run_job` or an
`exec` with options on a VM that is off the target image answers `FAILED_PRECONDITION`
(`vm_image_outdated`) before the claim and appends nothing.

## Control

`GetControl` reads the per-agent input lock (`control.rs`, table `computer.control_lock`).
`AcquireControl`, `ReleaseControl` and `RequestControl` move it. `AcquireControl` and `ReleaseControl`
take `expected_version`, and a stale version is `ABORTED` (`lock_conflict`); `RequestControl` takes none.
A background loop scans every 5 s for expiry and idle warnings.

## Streaming

`OpenStream` is a bidirectional stream relaying the agent desktop's RFB bytes through the VM daemon.
The first client message names the desktop; later ones carry bytes. Client input is not filtered here;
the caller (platform-api gateway) does that.

## Peer certificate issuer

Every gRPC call, to `ComputerService` and `KeyDistribution` alike, first passes one check of who
issued the peer certificate (`peer_issuer.rs`). The issuer is the first certificate in
`VM_ISSUER_CA_CERT`:

- A `/vm/` peer is accepted only when its path is exactly `/vm/<ULID>`, its leaf names that issuer
  and the leaf's signature verifies with that issuer's key.
- Any other peer is accepted only when no certificate it presents has that issuer's name as subject
  or issuer.
- With the `fake` driver no issuer is configured: `/vm/` peers are always refused, others pass.

A refused call is `UNAUTHENTICATED` (`peer_issuer_not_allowed`), logged with the workload path and
the reason. An accepted call still goes through the workload checks of its RPC.

The service refuses to start when `VM_ISSUER_CA_CERT` is unreadable or not a CA certificate, or when
that CA also issued `COMPUTER_TLS_CERT`. The file is read once, at start. When replacing the issuer,
keep its subject name or replace the root, and restart computer-runtime. A VM restored with a leaf
from the old issuer cannot sync `/shared` until its next cold boot.

## Shared-file RPCs (agent writes)

A guest VM daemon calls these on behalf of an agent running inside the VM. The caller identity
(SPIFFE `spiffe://…/vm/<vm_id>`) must match the request `vm_id`; the VM must be `kind=shared`, or
an isolated VM whose agent has `shared_enabled` in `computer.agent_settings` (no row means off),
and the agent must have a desktop on that VM. The setting is read live on every call, so turning
it off denies the very next call without any wake; `GetStatus.shared_enabled` and the desktop
mount (`ensure_desktop`) follow the same rule, and the `computer.vm.shared_enabled` column is
synced (version bumped) when the desktop is ensured or the VM wakes.

| RPC                 | Effect                                                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PutSharedFile`     | Validates the path, quota and 100 MiB limit; returns a presigned 5-minute PUT URL, `object_key` and `expires_at` (no GET URL); changes nothing in the database.                                                    |
| `CommitSharedFile`  | After the upload, HEAD-checks the object, upserts the `computer.shared_file` row (`last_actor = agent:<id>`) and appends one `shared_file.written` event. `expected_version` makes a stale write a no-op conflict. |
| `MoveSharedFile`    | Renames a file; one `shared_file.moved` event.                                                                                                                                                                     |
| `DeleteSharedFile`  | Deletes the file's row (no soft delete); one `shared_file.deleted` event.                                                                                                                                          |
| `ListSharedChanges` | Files changed since a cursor, with presigned GET URLs.                                                                                                                                                             |

Every mutation is one transaction as the `computer_service` role (row-level security applies) that
updates the row and appends a single event with source `agent:<agent_id>` and trust `untrusted`.
A per-user advisory lock serialises quota checks. Path rules mirror `packages/db/src/shared-path.ts`;
both suites read `packages/db/src/shared-path-vectors.json`.

Object keys are `shared/<user_id>/<agent_id>/<sha256>`; presigned URLs are computed offline (SigV4).
Upload URLs sign `content-length;host;x-amz-content-sha256` with the declared hash as payload hash,
so the store accepts only that exact body.

## Agent file tool (`ExecuteFileAction`, issue #331)

`ExecuteFileAction` runs the `files@1` tool (`read`, `list`, `write`, `delete`) on the agent's own
folder `agents/<agent_id>/` of the user's shared folder. Only the agent worker may call it. The
decision is re-checked exactly as for `ExecuteComputerAction` (same refusal reasons, claim and
audit events, and the same refusal while the user holds the input lock), but no VM is needed.
Paths are relative to the agent's folder;
anything that leaves it (`..`, encoded or backslash forms, another agent's folder) is the
expected failure `path_outside_agent_folder`. For `read` and `list`, a single
leading `/` makes the rest relative to the user's whole shared root (`/test-upload.txt` is the
stored path `test-upload.txt`; list prefix `/` lists everything, other agents' folders
included) while the agent's computer settings give it shared files (not isolated, or isolated with
`shared_enabled` on; otherwise `path_outside_agent_folder`), validated like any other path, so `//x` and `/../x` still fail. Their results then
show `/`-prefixed paths, and a list cursor takes the same form. `write`, `edit` and `delete`
accept a leading `/` too, within the agent write scope below. A room folder also needs the same
gate and a change there counts against `SHARED_FILES_QUOTA_BYTES` only; the own folder through `/`
is the relative path, with the agent quota and no gate. Everything is keyed by the caller's user.

**Agent write scope.** An agent may write only under its own folder `agents/<agent_id>/` and under
`rooms/<room_id>/` of a room (of its user, not archived) it is a current member of. Everything else
is refused: the shared root and user folders, other agents' folders, `uploads/`, other rooms, and
the bare `agents`, `rooms`, own-folder and room-folder entries. `files@1` `write`, `edit` and
`delete` always apply it and answer `path_outside_agent_folder`. The VM sync put, commit, move
(both ends) and delete apply it unless `SHARED_SYNC_WRITE_SCOPE` is `off`, and answer
`PERMISSION_DENIED` (`path_outside_agent_folder`); the VM daemon then moves a refused file to
`agents/<writer>/misplaced/` and restores the server's version. If room membership cannot be read,
the write fails with that backend error and may be retried. Users (Platform API) are not held to
the scope.

- Caps: a write is at most 256 KiB (`too_large`), an agent keeps at most `FILES_AGENT_QUOTA_BYTES`
  under its folder and the user at most `SHARED_FILES_QUOTA_BYTES` overall (`quota_exceeded`).
  Both quotas are checked under the same per-user advisory lock (`shared_file_quota:<user_id>`) as
  the platform API's `putSharedFile` and the VM write RPCs, so concurrent writers never exceed them.
- Expected failures (`not_found`, `version_conflict`, `quota_exceeded`, `too_large`, `not_text`,
  `path_outside_agent_folder`, `invalid_pattern`, `edit_not_found`, `edit_ambiguous`) come back
  as `{"error": code}` results; the decision is consumed.
  A backend failure releases the claim instead, so the same request may retry.
- Every change appends `shared_file.created`, `.updated` or `.deleted` with source `agent:<id>`,
  trust `untrusted` and a payload of `{path, version, size_bytes, sha256}` (never content).
- Content is stored through internal presigned PUT/GET URLs. Without `SHARED_FILES_S3_*` the RPC
  answers `UNAVAILABLE` (`files_unavailable`) before anything is claimed.
- A replayed decision answers `already_executed` with the recorded summary and writes nothing.

## Computer settings and VM placement (issue #224)

computer-runtime owns `computer.agent_settings` (`GetComputerSettings` / `UpdateComputerSettings`
with `expected_version`; a stale write is a version conflict carrying the current settings). A
successful update appends one `computer.settings_changed` event (trust `system`, source
`computer-runtime`). Lifecycle RPCs take `(user_id, agent_id)` only: the VM placement (shared vs
isolated, `shared_enabled`) is resolved here from the stored settings. The removed `kind` request
field is reserved in the proto, so callers cannot override placement. platform-api proxies the
REST settings routes to these RPCs and holds no write grants on `computer.agent_settings`
(migration `0042_computer_settings_owner.sql`).

An agent's isolated VM can be given a larger size within the deployment's caps
(`UpdateComputerSettings`; only the Platform API may call it). Above a cap, below a default, or a
workspace below the stored value is refused, never clamped. CPU and memory apply at the next cold
boot only, read from the settings right before it; a snapshot restore keeps its old size and a
shared VM always uses the defaults (its workspace volume is grown to the default workspace on a
cold boot, never down). The built-in default workspace and the built-in cap are both 100 GiB, so an
isolated VM cannot be given a larger workspace until `FIRECRACKER_MAX_WORKSPACE_GIB` is raised. A
boot that fails at a stored size records why (`size_failure_reason`), and later boots use the last booted CPU and memory, else the defaults, until
the user saves a new size or calls `RestartToApply`. `RestartToApply` cold-boots the VM, refused with
`restart_input_held`, `restart_tasks_unfinished` or `restart_programs_running` when that would hurt
any agent on the VM (its desktops, its program owners, the owner of an isolated VM), and with
`restart_in_progress` while the VM is already starting. It answers once the reset is claimed; the
boot goes on after the answer. A restart onto a fresh system disk keeps `/shared` (see Shared disk).

## Shared computer

Four RPCs name the user's shared VM by `user_id` alone, with no agent; only the Platform API may
call them (`PERMISSION_DENIED` for every other caller):

| RPC                     | Behaviour                                                                                                                                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GetSharedComputer`     | A read that never wakes or creates the VM. `exists` is false when the user has no shared VM. Otherwise: `vm_id`, `state`, `version`, the agents on the VM (desktops and program owners), `programs_running`, the booted size, and `root_agent_ids` (the user's non-isolated agents with root enabled, on the VM or not). |
| `RestartSharedComputer` | `RestartToApply` of the shared VM with the same refusals, without requiring an agent on it; `NOT_FOUND` (`vm_not_found`) when the user has no shared VM.                                                                                                                                                                 |
| `ListSharedPackages`    | `ListPackages` for the shared VM.                                                                                                                                                                                                                                                                                        |
| `AnswerSharedOffer`     | `AnswerOffer` for an offer of the shared VM; an offer of any other VM answers `NOT_FOUND` (`offer_not_found`).                                                                                                                                                                                                           |

## Sub-agent workspaces

`PrepareSubAgentWorkspace`, `FinishSubAgentWorkspace` and `MergeSubAgentWorkspaces` make, end and
merge the workspaces of an agent's sub-agents: a git worktree at `~/.sub-agents/<sub_agent_id>` on
branch `sub/<sub_agent_id>`, or a plain folder when no repository is named. They carry no action
token, so only the Agent Runtime may call them (`PERMISSION_DENIED` `caller_not_allowed` for every
other caller, the Platform API included), and the agent must be the user's (`PERMISSION_DENIED`
`agent_not_owned`). A malformed field answers `INVALID_ARGUMENT` naming it; the VM daemon validates
again. Prepare and merge are idempotent on `request_id`. Nothing unmerged is ever deleted.

- **Wake.** Prepare and merge wake the agent's VM as an action does. A wake that took longer than
  5 seconds answers `UNAVAILABLE` (`vm_not_ready`) without calling the daemon: the wake goes on by
  itself, and the caller's next try finds the VM running with the whole deadline left. Finish never
  wakes a VM: one that is not RUNNING answers `FAILED_PRECONDITION` (`vm_not_running`) and the caller
  asks again later.
- **Outdated image.** A VM off the target image, or one whose daemon does not know the RPC, answers
  `FAILED_PRECONDITION` (`vm_image_outdated`).
- **Activity.** Each call records activity on the VM, and a VM held by a driver call answers
  `UNAVAILABLE` (`vm_busy`). A running merge records activity again every tenth of
  `IDLE_PAUSE_AFTER_SECS` (at least every second), so the idle loop never pauses the VM under it.
- **Deadlines.** The daemon call of a prepare or a finish is bounded at 150 seconds and that of a
  merge at 540 seconds; past it the call answers `DEADLINE_EXCEEDED` (`workspace_timed_out`).
  Callers allow 160 and 560 seconds, which covers the wake too.
- **Refusals.** The daemon's `workspace_git_failed`, `workspace_refused`, `workspace_no_git` and
  `workspace_target_missing` are passed on as `FAILED_PRECONDITION`. A daemon `INVALID_ARGUMENT`
  answers the fixed `workspace_invalid_argument`, never the daemon's text. Any other driver failure
  is `UNAVAILABLE` (`driver_failed`). No call logs a repository path, a branch or a conflict path.

## Verify runs and repository facts

`StartVerifyRun`, `GetVerifyRun`, `StopVerifyRun` and `GetRepoFacts` start a verify run of an
agent's repository at a commit (a setup, then each check), read or stop it, and read facts about the
repository. They run commands in the user's VM without an action token, so only the Agent Runtime
may call them (`PERMISSION_DENIED` `caller_not_allowed` for every other caller, the Platform API and
the Agent Worker included), and the agent must be the user's (`PERMISSION_DENIED`
`agent_not_owned`), checked before the agent's VM is looked up. A malformed field answers
`INVALID_ARGUMENT` naming it; the VM daemon validates again. Start is idempotent on `run_id`.

- **Wake.** Start and repo facts wake the agent's VM as a sub-agent workspace prepare does: a wake
  that took longer than 5 seconds answers `UNAVAILABLE` (`vm_not_ready`) without calling the daemon.
  Get and stop never wake a VM: on one that is not RUNNING, get answers `VERIFY_RUN_STATE_LOST` and
  stop answers OK.
- **Activity.** Each call on a RUNNING VM records activity on it, so the Agent Runtime polling a run
  every few seconds keeps the VM from idling out. A VM held by a driver call answers `UNAVAILABLE`
  (`vm_busy`).
- **Cache key.** The daemon's build cache key is the first 32 hex characters of
  `sha256(cache_seed + "\n" + target image version)`, so a new image never reuses an old cache.
- **Outdated image.** Start and repo facts on a VM off the target image answer `FAILED_PRECONDITION`
  (`vm_image_outdated`) before the daemon is called. Start only ever calls the daemon's checked start,
  which honours the expected script hashes, `resolve_only` and report paths; a daemon without it
  answers `UNIMPLEMENTED`, which is `vm_image_outdated` too, and nothing was started. The image
  check is only the cheaper first refusal; the daemon's answer is the proof.
- **Refusals.** The daemon's `repo_refused`, `repo_no_git`, `repo_git_failed`, `repo_grafts`,
  `repo_too_large`, `verify_setup_needs_vsock` and `verify_refused` are passed on as
  `FAILED_PRECONDITION`, its `verify_queue_full` and `repo_facts_busy` as `RESOURCE_EXHAUSTED`. A daemon `INVALID_ARGUMENT` answers the fixed
  `verify_invalid_argument`, never the daemon's text. A passed deadline is `DEADLINE_EXCEEDED`
  (`verify_timed_out`); any other driver failure is `UNAVAILABLE` (`driver_failed`). No call logs a
  command, a path, a script, an output or a report.

## Metrics (issue #8)

`GET /metrics` on the health port (`PORT`) answers the Prometheus text format (`src/metrics.rs`). Every value is in seconds, in fixed buckets (0.01 to 120 s, then `+Inf`). Labels come from closed sets only; a VM id is never a label (it is in the log line below).

| Family                                                   | Labels                        | What                                                                                                   |
| -------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `computer_runtime_wake_seconds`                          | `how`, `outcome`, `cold_boot` | One bring-up, from its claim to the cold-boot bookkeeping after the clock set                          |
| `computer_runtime_phase_seconds{phase="driver"}`         | `how`, `outcome`              | The driver call (`start`, `reset`, `resume`, `restore` = the snapshot restore API, `restore_archived`) |
| `computer_runtime_phase_seconds{phase="daemon_ready"}`   | `how`, `outcome`              | From the end of the driver call to the daemon's first mTLS answer (the first heartbeat)                |
| `computer_runtime_phase_seconds{phase="set_clock"}`      | `how`                         | Setting the guest clock (best effort, failures are logged)                                             |
| `computer_runtime_phase_seconds{phase="ensure_desktop"}` | `outcome`                     | The daemon starting or confirming one agent desktop                                                    |
| `computer_runtime_phase_seconds{phase="stream_open"}`    | `outcome`                     | Opening one desktop stream (ends before the first frame)                                               |
| `computer_runtime_phase_seconds{phase="archive_fetch"}`  | `outcome`                     | Firecracker driver: copying an ARCHIVED VM back from cold storage                                      |

`how` is `start`, `reset`, `resume`, `restore` or `restore_archived`; `outcome` is `ok` or `error`. A phase that never ended (not reached, or cut at the lease deadline) is not recorded.

Each finished bring-up logs one info line `wake finished` with `vm_id`, `how`, `outcome`, `cold_boot`, `total_ms`, `driver_ms`, `daemon_ready_ms` and `set_clock_ms` (`-1` for a phase that never ended).

Reserved, not emitted yet (no code exists, so no value is made up): the UFFD page-server phases of the cold-wake design (`handler_ready`, `handler_copy_done`, the guest fault count), the first frame per desktop (needs the first RFB framebuffer update to be parsed), and the Firecracker API-socket metrics and logs.

## Deployment limits

What an operator must know before running the Firecracker driver (issue #11):

- **Guest memory is stored unencrypted.** Snapshots (`FIRECRACKER_STATE_DIR`) and archives
  (`FIRECRACKER_ARCHIVE_DIR`) hold the guest's RAM, including browser sessions and the VM's 30-day
  key. Whoever reads those files can use them.
- **The host disk must be encrypted at rest.** This covers the disk or volume behind both
  directories. The runtime cannot check it; the operator does.
- **The cold tier is not backed up.** `deploy/backup/backup.sh` skips `computer-runtime-cold-tier`.
  `computer-runtime-state` is backed up because it holds the home disks, so those backups can hold
  guest memory from local snapshots: keep them encrypted (`backup.sh` always does) and erase them
  per account (`deploy/backup/README.md`).
- **Single server only.** This is accepted for one self-hosted server. No hosted, multi-tenant or
  cloud deployment may run until #11 ships with C11-2 and C11-3.
- **Account erasure does not delete VM files yet.** The RPC exists: `EraseUserComputers(user_id)`
  (#173, WP-4b) destroys every VM of a user, the isolated ones and the shared VM, with their
  directories, snapshots and archives. But nothing calls it. The erasure worker that should call
  it in stage 3 is not built (#171; `docs/architecture/account-erasure-worker.md` is design only),
  so erasing an account does not remove that user's VM directory, snapshots or archives from the
  host. Until the worker calls it and checks that none are left, an operator who must erase a user
  deletes those files by hand and expires the backups that hold them.

## Shutdown

On SIGTERM or SIGINT the service, in this order:

1. stops the idle loop and the control loop, so nothing pauses, wakes or resets a VM during the next step;
2. hibernates every RUNNING or PAUSED VM it holds a VMM for, within `SHUTDOWN_HIBERNATE_DEADLINE_SECS`;
3. lets the health and gRPC servers shut down;
4. exits 0.

A VM not hibernated within the deadline stays as it was. Its VMM ends with the process, so the next start marks it `vmm_lost` and the VM cold-boots on its kept system disk. A VM hibernated at shutdown stays asleep until its next use, so a keep-awake program on it stays frozen until then. The Compose stop grace period for this service is 150 s.

## Configuration

| Variable                                      | Default       | Purpose                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                | required      | Postgres connection string                                                                                                                                                                                                                                                                                                                                              |
| `PORT`                                        | 4240          | Health HTTP port                                                                                                                                                                                                                                                                                                                                                        |
| `GRPC_PORT`                                   | 4241          | mTLS gRPC port                                                                                                                                                                                                                                                                                                                                                          |
| `LOG_LEVEL`                                   | info          | Log level                                                                                                                                                                                                                                                                                                                                                               |
| `COMPUTER_TLS_CERT`                           | required      | PEM file: this service's SPIFFE certificate                                                                                                                                                                                                                                                                                                                             |
| `COMPUTER_TLS_KEY`                            | required      | PEM file: private key                                                                                                                                                                                                                                                                                                                                                   |
| `COMPUTER_TLS_BUNDLE`                         | required      | PEM file: trust bundle for peers (also used toward the VM daemon)                                                                                                                                                                                                                                                                                                       |
| `VM_DRIVER`                                   | fake          | VM driver: `fake` or `firecracker`; empty is `fake`, anything else is refused                                                                                                                                                                                                                                                                                           |
| `VM_IMAGE_VERSION`                            | base-1        | Target image: every cold boot uses it, and VMs on another image move onto it at safe points (see Image digest and target image)                                                                                                                                                                                                                                         |
| `VM_DAEMON_URL_TEMPLATE`                      | unset         | VM daemon gRPC URL with `{vm_id}` (driver `fake`); unset uses in-memory fake desktops. Ignored (warned) with `VM_DRIVER=firecracker`: the runtime dials through the VM's vsock device                                                                                                                                                                                   |
| `VM_DAEMON_TLS_DOMAIN`                        | vm-daemon     | Server name the VM daemon's certificate must carry                                                                                                                                                                                                                                                                                                                      |
| `VM_READY_TIMEOUT_SECS`                       | see note      | Seconds a start or wake waits for the VM daemon to answer over mTLS before the VM is FAILED; default 90, or `VM_CLAIM_TIMEOUT_SECS` - 1 if smaller; must be >= 1 and < that                                                                                                                                                                                             |
| `VM_ISSUER_CA_CERT`                           | required*     | Absolute path of the PEM issuer CA certificate that signs each Firecracker guest's leaf; ignored with the `fake` driver                                                                                                                                                                                                                                                 |
| `VM_ISSUER_CA_KEY`                            | required*     | Absolute path of that CA's PEM private key; ignored with the `fake` driver                                                                                                                                                                                                                                                                                              |
| `COMPUTER_VM_EXTRA_CA_CERTS`                  | unset         | Absolute path of a PEM file of one or more CA certificates (no key), trusted by each guest VM. Unset stages nothing. Limits and setup: see the note below the table.                                                                                                                                                                                                    |
| `FIRECRACKER_BIN`                             | required*     | Absolute path of the `firecracker` binary; must be executable                                                                                                                                                                                                                                                                                                           |
| `FIRECRACKER_JAILER_BIN`                      | unset         | Absolute path of `jailer`; unset runs Firecracker unjailed                                                                                                                                                                                                                                                                                                              |
| `FIRECRACKER_JAILER_UID`                      | unset         | Uid Firecracker drops to; a number, required with the jailer                                                                                                                                                                                                                                                                                                            |
| `FIRECRACKER_JAILER_GID`                      | unset         | Gid Firecracker drops to; a number, required with the jailer                                                                                                                                                                                                                                                                                                            |
| `FIRECRACKER_STATE_DIR`                       | required*     | Absolute per-VM state directory; created at startup. Holds snapshots (guest memory, unencrypted): encrypt its disk at rest                                                                                                                                                                                                                                              |
| `FIRECRACKER_IMAGE_DIR`                       | required*     | Absolute directory of `<version>/{rootfs.ext4,vmlinux}`; must exist                                                                                                                                                                                                                                                                                                     |
| `FIRECRACKER_ARCHIVE_DIR`                     | required*     | Absolute cold-storage dir outside the state dir; holds `.magnet-cold-tier`. Archives hold unencrypted guest memory: encrypt at rest, never back up                                                                                                                                                                                                                      |
| `FIRECRACKER_NETWORK`                         | true          | `true` or `false`; `true` runs each jailed VMM in its own empty network namespace and needs the jailer. The guest has no network interface either way                                                                                                                                                                                                                   |
| `FIRECRACKER_EGRESS_PROXY_ADDR`               | unset         | `host:port` of the Egress Proxy's forward-proxy listener, relayed from host vsock port 4212 over mTLS (for example `egress-proxy:4213`, which must be the Egress Proxy's VM listener, the only one that accepts the `MAGNET-VM` preamble the relay sends on 4212); needs `COMPUTER_TLS_CERT`, `_KEY` and `_BUNDLE`; unset means no relay and no egress for the desktops |
| `FIRECRACKER_OBJECT_STORE_ADDR`               | see note      | `host:port` of the object store, relayed from host port 4243; default the host and port of `SHARED_FILES_S3_PUBLIC_ENDPOINT`, else of `SHARED_FILES_S3_ENDPOINT`; none means no relay                                                                                                                                                                                   |
| `FIRECRACKER_VCPUS`                           | 2             | Guest vCPUs, 1 to 32                                                                                                                                                                                                                                                                                                                                                    |
| `FIRECRACKER_MEM_MIB`                         | 2048          | Guest memory in MiB, at least 128                                                                                                                                                                                                                                                                                                                                       |
| `FIRECRACKER_WORKSPACE_GIB`                   | 100           | Workspace volume size in GiB, greater than zero                                                                                                                                                                                                                                                                                                                         |
| `FIRECRACKER_SHARED_GIB`                      | 10            | Shared disk size in GiB, greater than zero; a cold boot grows a smaller disk to it, never shrinks                                                                                                                                                                                                                                                                       |
| `FIRECRACKER_MAX_VCPUS`                       | 8             | Most vCPUs an isolated VM may be given, up to 32 and at least `FIRECRACKER_VCPUS` (unset: the larger of the two)                                                                                                                                                                                                                                                        |
| `FIRECRACKER_MAX_MEM_MIB`                     | 16384         | Most memory in MiB an isolated VM may be given, up to 1048576 and at least `FIRECRACKER_MEM_MIB` (unset: the larger of the two)                                                                                                                                                                                                                                         |
| `FIRECRACKER_MAX_WORKSPACE_GIB`               | 100           | Largest workspace in GiB an isolated VM may be given, up to 16384 and at least `FIRECRACKER_WORKSPACE_GIB` (unset: the larger of the two)                                                                                                                                                                                                                               |
| `FIRECRACKER_BOOT_ARGS`                       | see note      | Kernel command line; the default has no `root=`, Firecracker adds it                                                                                                                                                                                                                                                                                                    |
| `IDLE_PAUSE_AFTER_SECS`                       | 600           | Idle time until RUNNING becomes PAUSED                                                                                                                                                                                                                                                                                                                                  |
| `IDLE_HIBERNATE_AFTER_SECS`                   | 7200          | Idle time until PAUSED becomes HIBERNATED                                                                                                                                                                                                                                                                                                                               |
| `IDLE_ARCHIVE_AFTER_SECS`                     | 2592000       | Idle time until HIBERNATED becomes ARCHIVED                                                                                                                                                                                                                                                                                                                             |
| `IDLE_SCAN_INTERVAL_SECS`                     | 30            | Seconds between idle scans                                                                                                                                                                                                                                                                                                                                              |
| `SHUTDOWN_HIBERNATE_DEADLINE_SECS`            | 120           | Seconds the shutdown hibernate may run; 0 turns it off. See Shutdown                                                                                                                                                                                                                                                                                                    |
| `PROGRAM_KEEP_AWAKE_MIN_MINUTES`              | 10            | Fewest keep-awake minutes an agent may ask for in `start_program`'s `keep_awake_minutes` or `keep_program_awake`'s `minutes`; a smaller ask is refused                                                                                                                                                                                                                  |
| `PROGRAM_KEEP_AWAKE_MAX_MINUTES`              | 1440          | Most keep-awake minutes an agent may ask for in those fields; a larger ask is refused                                                                                                                                                                                                                                                                                   |
| `PROGRAM_KEEP_AWAKE_GRACE_SECS`               | 900           | Seconds the VM stays held awake after a keep-awake check-in was asked and went unanswered                                                                                                                                                                                                                                                                               |
| `PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX`           | 0             | Times in a row a due keep-awake check is renewed by the minutes the agent last chose, without asking it, because the program's log file changed (size or modification time; never its content) since the sweep last looked. 0 turns it off: every due check asks the agent. At most 10                                                                                  |
| `PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES` | 1440          | Most minutes all the automatic renewals since the agent's own last renewal may add up to; a renewal that would pass it asks the agent instead. 1 to 10080 per renewal allowed, so at most 100800                                                                                                                                                                        |
| `RUN_JOB_MAX_MINUTES`                         | 120           | Most minutes a `run_job` may ask for in `minutes`; a larger ask is refused                                                                                                                                                                                                                                                                                              |
| `WAKE_MAX_PENDING_PER_USER`                   | 30            | Most pending `wake_when` wakes one user may have across all their agents; a program wake counts until it fires or its deadline passes. Zero, empty or invalid falls back to the default with a warning                                                                                                                                                                  |
| `WAKE_MAX_PENDING_PER_AGENT`                  | 5             | Most pending wakes one agent may have; same fallback                                                                                                                                                                                                                                                                                                                    |
| `SHARED_FILES_S3_ENDPOINT`                    | unset         | MinIO/S3 endpoint; endpoint, access key and secret key are all set or all unset                                                                                                                                                                                                                                                                                         |
| `SHARED_FILES_S3_PUBLIC_ENDPOINT`             | endpoint      | Endpoint named in the presigned URLs handed to VMs; also the object-store relay target unless `FIRECRACKER_OBJECT_STORE_ADDR` is set                                                                                                                                                                                                                                    |
| `SHARED_FILES_S3_ACCESS_KEY`                  | unset         | Access key                                                                                                                                                                                                                                                                                                                                                              |
| `SHARED_FILES_S3_SECRET_KEY`                  | unset         | Secret key                                                                                                                                                                                                                                                                                                                                                              |
| `SHARED_FILES_S3_BUCKET`                      | magnet-shared | Bucket                                                                                                                                                                                                                                                                                                                                                                  |
| `SHARED_FILES_S3_REGION`                      | us-east-1     | SigV4 region                                                                                                                                                                                                                                                                                                                                                            |
| `SHARED_FILES_QUOTA_BYTES`                    | 5 GiB         | Per-user total shared bytes                                                                                                                                                                                                                                                                                                                                             |
| `FILES_AGENT_QUOTA_BYTES`                     | 100 MiB       | Bytes one agent may keep in its folder                                                                                                                                                                                                                                                                                                                                  |
| `SHARED_SYNC_WRITE_SCOPE`                     | enforce       | `enforce` holds VM sync put, commit, move (either end) and delete to the agent write scope (see Agent file tool); `off` accepts any path. The `files@1` tool applies the scope either way                                                                                                                                                                               |
| `SHARED_RELEASE_SWEEP`                        | off           | Hourly sweep of released shared-file objects (#1430): `off` starts no loop; `log` reads and logs the release table's health only (no object store call, nothing deleted); `delete` removes an object 7 days after its release unless a file references it again, and refuses to run on a bucket that is or was versioned. Start with `log`                              |

`SHARED_SYNC_WRITE_SCOPE` is `enforce` when unset or empty; any value other than `enforce` or `off` is a startup error. To turn the VM sync check off, set `SHARED_SYNC_WRITE_SCOPE=off` in `.env` under Compose, or set the service's `SHARED_SYNC_WRITE_SCOPE` env value under Helm.

`COMPUTER_VM_EXTRA_CA_CERTS` names a file of one or more PEM CA certificates. A private key or a non-CA certificate is a startup error. At each cold boot the file is staged as `/etc/magnet/extra-ca.crt` on the guest's config drive. The in-VM daemon installs the certificates into the system trust store, each agent user's NSS database and Chromium's managed policy. The file holds at most 32 certificates; a file with more is a startup error. The VM CA is not affected. Running deployments need a rebuilt guest rootfs image (`pnpm vm:image`) for the daemon side. The deployment sets the variable when a CA file is supplied; do not set it directly. Compose: set `COMPUTER_VM_EXTRA_CA_CERTS_HOST_PATH` in `.env` to the PEM file, which is mounted read-only at `/var/run/magnet/extra-ca/ca.pem`. Helm: set `services.computer-runtime.optionalCaFile.configMap` and `.key` to a ConfigMap holding the PEM file, certificates only and never a private key.

Without the `SHARED_FILES_S3_*` trio, `PutSharedFile`, `CommitSharedFile` and `ListSharedChanges`
answer `UNAVAILABLE` (`shared_files_unavailable`) after their validation and authorization checks;
`MoveSharedFile` and `DeleteSharedFile` still change the rows. The
`IDLE_*` values and both quotas must be numbers greater than zero, or the service refuses to start. `PROGRAM_KEEP_AWAKE_MIN_MINUTES` and `PROGRAM_KEEP_AWAKE_MAX_MINUTES` must be whole numbers from 1 to 10080, `PROGRAM_KEEP_AWAKE_GRACE_SECS` a whole number greater than zero, `PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX` a whole number from 0 to 10, `PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES` a whole number from 1 to 100800, `RUN_JOB_MAX_MINUTES` a whole number from 1 to 120, and a minimum above the maximum also refuses to start. `PORT` and `GRPC_PORT` fall back to their defaults when unparsable.

Each keep-awake renewal made without the agent (`PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX` above 0) appends one `computer.keep_awake_auto_renewed` event (trust `system`; payload `vm_id`, `agent_id`, `name`, `task_id`, `previous_check_at`, `check_at`, `renewals`; never log content) in the transaction of the guarded update, so two scans racing on one renewal append one.

`VM_DRIVER` accepts `fake`, `firecracker` or empty (`fake`); any other value refuses to start. The
`FIRECRACKER_*` variables are read only when `VM_DRIVER=firecracker`; `*` marks the ones that are
then required, as are `VM_ISSUER_CA_CERT`, `VM_ISSUER_CA_KEY` and, as an absolute path, `COMPUTER_TLS_BUNDLE`
(copied to each guest). The three directories and `FIRECRACKER_BIN` and `FIRECRACKER_JAILER_BIN` must be
absolute paths without `.` or `..`; `FIRECRACKER_ARCHIVE_DIR` must not be inside
`FIRECRACKER_STATE_DIR`. `FIRECRACKER_JAILER_UID` and `_GID` must both be set with the jailer and
are refused without it. `FIRECRACKER_NETWORK=true` without `FIRECRACKER_JAILER_BIN` refuses to
start. With `FIRECRACKER_EGRESS_PROXY_ADDR` set, a missing, unreadable or invalid `COMPUTER_TLS_*`
file refuses to start, naming the variable. `FIRECRACKER_EGRESS_PROXY_ADDR` and
`FIRECRACKER_OBJECT_STORE_ADDR` must be `host:port`: a
DNS name (one trailing dot allowed), an IPv4 address or a bracketed IPv6 address, and a port from
1 to 65535; an unspecified address (`0.0.0.0`, `[::]`) is refused. The object-store relay target is
`FIRECRACKER_OBJECT_STORE_ADDR` when set, else the host and port of
`SHARED_FILES_S3_PUBLIC_ENDPOINT` when set, else of `SHARED_FILES_S3_ENDPOINT`: the guest sends the
Host of its presigned URL unchanged, and those URLs name the public endpoint when there is one, so
the relay has to reach that host rather than the runtime's internal one. A malformed value refuses
to start, as does a `SHARED_FILES_S3_PUBLIC_ENDPOINT` or `SHARED_FILES_S3_ENDPOINT` that is not a
bare `http` or `https` URL (no path beyond `/`, query or fragment, as the presigner requires) when
it stands in for the object-store address. An empty `FIRECRACKER_*` value counts as unset.
The default `FIRECRACKER_BOOT_ARGS` is `console=ttyS0 reboot=k panic=1 pci=off init=/sbin/init`.
