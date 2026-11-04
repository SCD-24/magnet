# vm-daemon

The VM daemon runs inside each Agent VM and is the in-VM control point through which the platform drives the agent's sandboxed environment. It serves `/healthz` (default port 4230) and, when mTLS is configured, a gRPC `vmdaemon.v1.Desktop` service (default port 4231, callable only by `computer-runtime`). Configure with `PORT`, `GRPC_PORT`, `LOG_LEVEL` and `VM_DAEMON_TRANSPORT` (see [Transport](#transport)).

## Transport

`VM_DAEMON_TRANSPORT` is `tcp` (the default: the docker image and its container suite) or `vsock` (the Firecracker image, which has no network interface; it selects vsock through the unit drop-in `deploy/agent-vm/firecracker/rootfs/etc/systemd/system/vm-daemon.service.d/transport.conf`, not through `/etc/magnet/vm-daemon.env`, which the unit also reads with `EnvironmentFile=-` and which belongs to the provisioner). A provisioner `/etc/magnet/vm-daemon.env` that sets `VM_DAEMON_TRANSPORT` overrides the drop-in (systemd gives `EnvironmentFile=` precedence over `Environment=`), so never set it to `tcp` on a Firecracker guest. Any other value refuses start-up. The daemon logs the transport it selected at start (`transport selected`). mTLS is the same in both modes. The vsock ports are pinned in `src/vsock.rs` and are the contract with the Computer Runtime's Firecracker driver.

|                                           | `tcp`                                            | `vsock`                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `/healthz`                                | `0.0.0.0:<PORT>`                                 | `127.0.0.1:<PORT>` only                                                                                                             |
| gRPC (`Desktop`, `KeyDistribution`)       | `0.0.0.0:<GRPC_PORT>`                            | guest vsock port 4231; `GRPC_PORT` is not used                                                                                      |
| `/shared` sync to the Computer Runtime    | dials `VM_DAEMON_SYNC_URL`; off when it is unset | dials host vsock port 4241; `VM_DAEMON_SYNC_URL` is not read; on whenever `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID` are set         |
| Object store (presigned `/shared` URLs)   | fetched directly                                 | through the root-only unix socket `/run/vm-daemon/object-store.sock` (directory 0700, socket 0600), relayed to host vsock port 4243 |
| Egress Proxy relay for the agent desktops | not listening                                    | `127.0.0.1:3128`, relayed to host vsock port 4212                                                                                   |

Each relay (`src/relay.rs`) carries at most 64 connections at once; one over the cap is closed at once, and a target that does not accept within 10 s closes the connection. A relay never reads or logs the bytes it carries. On the first end of stream or error from either side, the relay closes both sides of that connection at once (it does not leave the other side half-open), so a finished connection frees its slot. When the egress relay cannot bind `127.0.0.1:3128` the daemon exits non-zero with an error naming the address: a daemon running without the relay would leave the port to whoever binds it first, and that process would be every desktop's proxy. When the object-store relay cannot bind its socket the sync stays off.

Every agent desktop is a transient systemd unit. Over `tcp` (the container image) it has `RestrictAddressFamilies=AF_UNIX` only: no IP properties and no proxy environment, because the guest has a network interface and the IP properties rely on cgroup-BPF. Over `vsock` the desktop network rules apply: `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `IPAddressDeny=any` and `IPAddressAllow=localhost`, so it reaches loopback and nothing else, and `SocketBindDeny=any`, so it never binds an IP socket (IPv4 or IPv6) and so cannot take `127.0.0.1:3128`, the relay port, even while the daemon restarts; unix sockets (its VNC socket) still bind. On `vsock` it also has `HTTP_PROXY`, `HTTPS_PROXY`, `http_proxy` and `https_proxy` set to `http://127.0.0.1:3128` and `NO_PROXY` set empty. Chromium's `--proxy-server` flag and `CONNECT` handling are later work (Set 9).

## Per-agent desktops

`Desktop.EnsureDesktop` provisions, idempotently, one Linux user per agent (`agent-<id>`), a dedicated X display, a desktop session (`agent-vm/desktop-session.sh`) and a VNC server listening only on a unix socket (`<run_root>/<user>/vnc.sock`, default run root `/run/magnet`; owner-only (0700 under the session umask 077), owned by that user). VNC never listens on TCP. `EnsureDesktop` returns once that socket accepts a connection (it polls every 200 ms for at most `VM_DAEMON_DESKTOP_READY_SECS` seconds, a whole number of at least 1, default 20; `0`, a negative or an unparsable value is logged as a warning and the default is used). At that cap the socket is tried once more under the daemon's desktop lock; a desktop this call started that still has no socket, and that no later call replaced, is stopped and the call fails with gRPC `INTERNAL` (`desktop_failed`); a desktop that was already running is left running. `Desktop.StopDesktop` tears the session down and keeps the user and home directory.

### Agent uids and home repair

An agent keeps one uid for good, because its home lives on the workspace disk and outlives the VM's root filesystem. The map from user to uid is `<home_root>/.magnet-agent-uids` (default `/home/.magnet-agent-uids`): owned by root, mode `0600`, one `<user> <uid>` line per agent. A uid is allocated once, in the agent range, and is never reused for another agent; entries are never removed. A user that already exists is checked against the map. A corrupt or unreadable map refuses to start the desktop (`policy violation: the uid map is corrupt`) rather than falling back to first-come uids. A new uid also skips any uid or gid found on files under the home root (a walk that does not follow symlinks or cross filesystems); a walk error refuses the allocation.

Before it prepares the home, `EnsureDesktop` repairs a home whose files belong to another owner (for example `.cache`, `.local`, `work` or Chromium's `Local State` left by an older uid). It scans with `find <home> -ignore_readdir_race -xdev ( ! -user <user> -o ! -group <user> ) -print -quit`; a clean home runs nothing more. Otherwise it runs `find <home> -ignore_readdir_race -xdev ( ! -user <user> -o ! -group <user> ) -execdir chown -h <user>:<user> {} +` and logs a `warn` naming the user. `find` never follows symlinks, `chown -h` changes a link and never its target, `-xdev` does not leave the home's filesystem, and `-execdir` runs `chown` inside the directory that holds each file, so an agent swapping a directory for a symlink during the repair cannot redirect root's `chown`. Only owner and group change; no data is rewritten or deleted, and `/shared` is not touched. `-ignore_readdir_race` means a file that vanishes during the walk is not a failure. A failing `find` or `chown` is logged as an error and fails the call, so the desktop does not start. Once a home is clean (or repaired) the daemon does not scan it again for as long as it runs; a VM reset restarts the daemon, so the scan runs again after every reset.

## /shared

`/shared` is `root:shared`, mode `2770`, with a default ACL of `g::rwX`. Agents with sharing enabled (or any agent while the VM is not isolated) join the `shared` group. When the VM is isolated and `shared_enabled` is false, the agent is not in the group and has no access to `/shared`. A `/shared` that still holds files is never deleted: the daemon only removes an empty one (`rmdir`), so a non-empty directory is left in place and `EnsureDesktop` still succeeds; the agent leaves the group and, after its desktop restarts, cannot reach it.

## Key trust

The Computer Runtime relays the Policy Guard's execution-token keys over `guard.v1.KeyDistribution` (same mTLS port, callable only by `computer-runtime`), but the daemon does not trust the runtime with them. It reads only `signed_key_set`, a key set signed by the key-set root key, and ignores the unsigned `keys` field. The root public key is baked into the image at `/usr/local/share/magnet/keyset-root.pub` (`KEY_SET_ROOT_PATH`, 64 hex chars) by the `KEYSET_ROOT_PUBKEY` build arg of `deploy/docker/agent-vm.Dockerfile`. The path is fixed: no env var or `/etc/magnet` setting changes it, so rotating the root needs a new image.

The daemon starts with no keys. A refused set keeps the keys already trusted. Refusals are `FAILED_PRECONDITION` with these messages:

- `key_set_root_missing`: the image has no (valid) root key file. The daemon still starts, but accepts no key set, so every `AgentInput` is refused.
- `key_set_unsigned`: `signed_key_set` is empty.
- `key_set_invalid`: bad signature (e.g. another root), wrong audience or shape, or a malformed key.
- `key_set_expired`: past its `exp`.

A valid set with an older `iat` than the one held is ignored (`accepted = 0`, the newer keys stay), so a replayed old set cannot roll keys back. A validly signed empty set revokes every key. The held set is used only until its `exp` plus 5 s clock skew: after that no key is trusted (inputs fail `token_invalid`) until a fresh signed set arrives.

## Agent input

`Desktop.AgentInput` needs the Policy Guard's action token for exactly this input, verified against the root-trusted keys. The token must be signed by a trusted key and bound to the agent, tool, destination, credential handle and canonical (RFC 8785) arguments, and `kind`/`args` must equal the input derived from `tool_ref` and `arguments`. Each decision runs at most once per daemon lifetime. A token is accepted up to 420 s past its `exp` (`DAEMON_EXPIRY_GRACE_SECS`, the agent-worker action deadline). Refusals are `FAILED_PRECONDITION`, checked before the input reaches the desktop:

- `token_invalid`: no trusted keys, or the token does not verify.
- `token_missing`: no token.
- `token_mismatch`: non-canonical arguments, or the token or `kind`/`args` belong to another input.
- `token_expired`: past `exp` plus the grace.
- `token_replayed`: the decision already ran.

After the token, the input must name the display `EnsureDesktop` started the agent's desktop on (read back from the desktop's unit after a daemon restart); another display, or an agent without a running desktop, is `FAILED_PRECONDITION` `display_mismatch`. `EnsureDesktop` refuses a display already recorded for another agent the same way. While the user holds the agent's lock (`SetControl`), input is `FAILED_PRECONDITION` `control_held_by_user`.

### Live-view stream

`Desktop.StreamDesktop` relays the viewer's RFB (RFC 6143) stream to the agent's VNC socket, and x11vnc there accepts input. So the daemon parses the client-to-server stream (handshake: `ProtocolVersion` 3.7 or 3.8, security type None or VNC auth, `ClientInit`; then each message by its fixed or length-prefixed size) and forwards input messages (`KeyEvent`, `PointerEvent`, `ClientCutText`, `SetDesktopSize`, xvp, QEMU extended key) only while the user holds the agent's lock (`SetControl`) and the stream holds a valid control token for the agent. Both are read at each input message, so a `SetControl` takes effect on the next one. Without both they are dropped and the viewer still receives the screen; every other message passes byte-exact. An unsupported version, security type or unknown message type closes the stream with `INVALID_ARGUMENT` `desktop_stream_protocol`. The filter (`src/rfb.rs`) mirrors `services/platform-api/src/rfb-filter.ts`; logs never carry stream contents.

The Policy Guard mints a control token (audience `vm-daemon-control`, at most 60 s) only after the user's explicit take-over, and the runtime forwards it on the stream as `control_token`, which any message may carry. Each stream keeps its own grant: a token must verify against the root-trusted keys and name the stream's agent (`sub`, ASCII case-insensitive), and is accepted before the data of the message carrying it is filtered. Input then passes until the latest accepted `exp` plus 5 s clock skew; an older token never shortens it, and a token on one stream opens no other. `SetControl` alone no longer lets input through. A refused token does not end the stream: input stays blocked and a `warn` names `control_token_invalid` (no trusted keys, or the token does not verify), `control_token_expired` or `control_token_mismatch` (another agent).

Logs name the refusal and the SHA-256 of the token id, never the token or key material.

## Container tests

`tests/image*.rs` (shared helpers in `tests/image_common/`) drive the real agent VM image (systemd, Xvfb, x11vnc, Chromium, this daemon) through its mTLS gRPC API and `exec`. Run it with `scripts/agent-vm-test.sh` (`CONTAINER_ENGINE='sudo podman'` for rootful podman); without `AGENT_VM_IMAGE` the tests skip. CI runs it as the `agent-vm-image` job of `.github/workflows/infra.yml`.

The daemon trusts only key sets signed by the key-set root key whose public half is baked into the image (`/usr/local/share/magnet/keyset-root.pub`, build arg `KEYSET_ROOT_PUBKEY`). The script generates a throwaway root under its work dir, bind-mounts the public hex read-only over that path in every VM (so any image, built with or without the arg, is tested against it), and passes the seed as `AGENT_VM_TEST_KEYSET_ROOT_SEED` so the tests can sign key sets and mint action tokens (`tests/image_input/keys.rs`). They cover an unsigned set (`key_set_unsigned`), a set signed by another root (`key_set_invalid`), a correctly signed set, `token_missing` and `token_replayed`. The key material exists only in the work dir and is removed on exit.

## /shared sync

The daemon keeps `/shared` in sync with the Computer Runtime's shared-file RPCs (`src/sync.rs`).

- **Watch**: fanotify on the `/shared` filesystem (`FAN_CLOSE_WRITE`, move and delete events with directory handles; needs root, kernel 5.9+). If fanotify is refused it falls back to recursive inotify, attributing writes to the file owner. The writer's uid is mapped through `/etc/passwd` (`agent-<id>`, uid range of agents) to the agent that is audited.
- **Upload**: events are debounced per path (500 ms); `.~*`, `*.swp` and `*.crdownload` are ignored until renamed to their final name. A write is `PutSharedFile`, `PUT` to the presigned URL, `CommitSharedFile`; a rename is exactly one `MoveSharedFile`; a delete is exactly one `DeleteSharedFile`.
- **Pull**: `ListSharedChanges` after a cursor persisted at `VM_DAEMON_SYNC_CURSOR` (default `/var/lib/magnet/shared.cursor`, with the version index `shared.index` and the server versions not applied locally `shared.diverged` beside it) on start, on wake from pause/hibernate (detected as a wall-clock jump) and every 30 s. Pulled files are written atomically as root, mode `0660` (dirs `2770`) in the `shared` group, and are not uploaded back (content already known to the server is skipped).
- **Conflicts**: the higher server version wins; a diverged local file is uploaded as `name (conflict <handle>).ext` and written locally under that name. When the server refuses the copy (over quota, name too long, too large, no free name), the server version is recorded as diverged and the local file is kept unchanged; a rename onto such a path keeps the old name on the server.

Enable with `VM_DAEMON_SYNC_URL` (Computer Runtime gRPC URL, read over `tcp` only), `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID`; optional `VM_DAEMON_SYNC_TLS_DOMAIN` (default `computer-runtime`) and `VM_DAEMON_SYNC_AGENT_ID` (agent for pulls and unattributed writes). Uses the daemon's mTLS material. Over `tcp` the sync is off without `VM_DAEMON_SYNC_URL`; over `vsock` it dials host vsock port 4241 and is on whenever the user and VM ids are set (see [Transport](#transport)). Over `vsock` with neither id set the sync is off with a warning (an image booted without a sync is not an error); a sync that is on but misses an id (over `tcp` with the URL set, or over `vsock` with only one id) is logged as an error and stays off. Transfer errors are logged without the presigned URL, so a signature never reaches the logs. The logic sits behind traits (`SharedApi`, `ObjectStore`, `EventSource`, `AgentResolver`) and is tested in-process with a fake runtime.

The image is built from `deploy/docker/agent-vm.Dockerfile`.
