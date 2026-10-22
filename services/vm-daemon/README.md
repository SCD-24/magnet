# vm-daemon

The VM daemon runs inside each Agent VM and is the in-VM control point through which the platform drives the agent's sandboxed environment. It serves `/healthz` (default port 4230) and, when mTLS is configured, a gRPC `vmdaemon.v1.Desktop` service (default port 4231, callable only by `computer-runtime`). Configure with `PORT`, `GRPC_PORT` and `LOG_LEVEL`.

## Per-agent desktops

`Desktop.EnsureDesktop` provisions, idempotently, one Linux user per agent (`agent-<id>`), a dedicated X display, a desktop session (`agent-vm/desktop-session.sh`) and a VNC server listening only on a unix socket (`<run_root>/<user>/vnc.sock`, default run root `/run/magnet`; owner-only (0700 under the session umask 077), owned by that user). VNC never listens on TCP. `Desktop.StopDesktop` tears the session down and keeps the user and home directory.

## /shared

`/shared` is `root:shared`, mode `2770`, with a default ACL of `g::rwX`. Agents with sharing enabled (or any agent while the VM is not isolated) join the `shared` group. When the VM is isolated and `shared_enabled` is false, the agent is not in the group and has no access to `/shared`. A `/shared` that still holds files is never deleted: the daemon only removes an empty one (`rmdir`), so a non-empty directory is left in place and `EnsureDesktop` still succeeds; the agent leaves the group and, after its desktop restarts, cannot reach it.

## Container tests

`tests/image.rs` drives the real agent VM image (systemd, Xvfb, x11vnc, Chromium, this daemon) through its mTLS gRPC API and `exec`. Run it with `scripts/agent-vm-test.sh` (`CONTAINER_ENGINE='sudo podman'` for rootful podman); without `AGENT_VM_IMAGE` the tests skip. CI runs it as the `agent-vm-image` job of `.github/workflows/infra.yml`.

## /shared sync

The daemon keeps `/shared` in sync with the Computer Runtime's shared-file RPCs (`src/sync.rs`).

- **Watch**: fanotify on the `/shared` filesystem (`FAN_CLOSE_WRITE`, move and delete events with directory handles; needs root, kernel 5.9+). If fanotify is refused it falls back to recursive inotify, attributing writes to the file owner. The writer's uid is mapped through `/etc/passwd` (`agent-<id>`, uid range of agents) to the agent that is audited.
- **Upload**: events are debounced per path (500 ms); `.~*`, `*.swp` and `*.crdownload` are ignored until renamed to their final name. A write is `PutSharedFile`, `PUT` to the presigned URL, `CommitSharedFile`; a rename is exactly one `MoveSharedFile`; a delete is exactly one `DeleteSharedFile`.
- **Pull**: `ListSharedChanges` after a cursor persisted at `VM_DAEMON_SYNC_CURSOR` (default `/var/lib/magnet/shared.cursor`, with the version index `shared.index` and the server versions not applied locally `shared.diverged` beside it) on start, on wake from pause/hibernate (detected as a wall-clock jump) and every 30 s. Pulled files are written atomically as root, mode `0660` (dirs `2770`) in the `shared` group, and are not uploaded back (content already known to the server is skipped).
- **Conflicts**: the higher server version wins; a diverged local file is uploaded as `name (conflict <handle>).ext` and written locally under that name. When the server refuses the copy (over quota, name too long, too large, no free name), the server version is recorded as diverged and the local file is kept unchanged; a rename onto such a path keeps the old name on the server.

Enable with `VM_DAEMON_SYNC_URL` (Computer Runtime gRPC URL), `VM_DAEMON_USER_ID` and `VM_DAEMON_VM_ID`; optional `VM_DAEMON_SYNC_TLS_DOMAIN` (default `computer-runtime`) and `VM_DAEMON_SYNC_AGENT_ID` (agent for pulls and unattributed writes). Uses the daemon's mTLS material. Without `VM_DAEMON_SYNC_URL` the sync is off. The logic sits behind traits (`SharedApi`, `ObjectStore`, `EventSource`, `AgentResolver`) and is tested in-process with a fake runtime.

The image is built from `deploy/docker/agent-vm.Dockerfile`.
