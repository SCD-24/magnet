# vm-daemon

The VM daemon runs inside each Agent VM and is the in-VM control point through which the platform drives the agent's sandboxed environment. It serves `/healthz` (default port 4230) and, when mTLS is configured, a gRPC `vmdaemon.v1.Desktop` service (default port 4231, callable only by `computer-runtime`). Configure with `PORT`, `GRPC_PORT` and `LOG_LEVEL`.

## Per-agent desktops

`Desktop.EnsureDesktop` provisions, idempotently, one Linux user per agent (`agent-<id>`), a dedicated X display, a desktop session (`agent-vm/desktop-session.sh`) and a VNC server listening only on a unix socket (`<run_root>/<user>/vnc.sock`, default run root `/run/magnet`; mode 0600, owned by that user). VNC never listens on TCP. `Desktop.StopDesktop` tears the session down and keeps the user and home directory.

## /shared

`/shared` is `root:shared`, mode `2770`, with a default ACL of `g::rwX`. Agents with sharing enabled (or any agent while the VM is not isolated) join the `shared` group. When the VM is isolated and `shared_enabled` is false, the agent is not in the group and has no access to `/shared`.

The image is built from `deploy/docker/agent-vm.Dockerfile`.
