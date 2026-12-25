<!-- generated:start edge:computer-runtime→vm-daemon -->
> **orphaned - edge removed from architecture.** This interaction no longer exists on the architecture canvas. Restore the connection, or resolve and delete this file.
<!-- generated:end edge:computer-runtime→vm-daemon -->

> **Note:** these calls are built and in use. Only the canvas edge is gone, because both sides are now one component (`computer-runtime`).

## Contract

The `Desktop` service is defined in `proto/vmdaemon/v1/desktop.proto` (26 rpcs; the file is the full list). The main ones:
- `EnsureDesktop` and `StopDesktop`: per-agent desktops.
- `StreamDesktop`: the RFB bytes of an agent's `vnc.sock`, relayed for the live view.
- `SetControl`: computer-runtime pushes every control lock change.
- `AgentInput`: one agent action, run as the agent's Linux user. It carries the Execution Token, which the daemon verifies on its own (`token_missing`, `token_invalid`, `token_mismatch`, `token_expired`, `token_replayed`; one use per decision). It is refused with `FAILED_PRECONDITION control_held_by_user` while the user holds the lock.

computer-runtime also pushes Policy Guard's public signing keys to the daemon with `PublishKeys` (`proto/guard/v1/key_distribution.proto`). Without keys the daemon refuses `AgentInput`.

computer-runtime is the **only** caller. It sends an agent action only after Policy Guard has allowed it.

## Auth

mTLS with SPIFFE ids. The daemon admits only computer-runtime's id (`COMPUTER_RUNTIME_WORKLOAD` in `services/vm-daemon/src/api.rs`). TLS material comes from `VM_DAEMON_TLS_*`. Each VM's daemon has its own id under `/vm/<vm_id>`. computer-runtime accepts calls from a daemon only for that daemon's own VM (`check_vm_caller` in `services/computer-runtime/src/api.rs`), for example for `/shared` sync.

## Flow

1. `EnsureRunning` only starts or wakes the VM; it does not call the daemon. computer-runtime calls `EnsureDesktop` from `ensure_desktop` in `lifecycle.rs`, which runs when a viewer opens a stream (`open_stream`) and before an agent action (`perform`).
2. When a viewer connects, `OpenStream` from platform-api starts the desktop as above, then becomes `StreamDesktop`.
3. Lock changes from `control.rs` are pushed with `SetControl` (`lifecycle.rs`).
4. Agent input arrives as `AgentInput` (`perform` in `lifecycle.rs`), after computer-runtime has verified the Execution Token and claimed the guard's decision. A daemon refusal with `control_held_by_user` comes back to agent-worker as `FAILED_PRECONDITION control_held_by_user`.

## Code

- computer-runtime: `services/computer-runtime/src/desktop.rs` (daemon client), `lifecycle.rs`, `control.rs`.
- vm-daemon: `services/vm-daemon/src/api.rs`, `desktop.rs`, `stream.rs`, `token.rs` (Execution Token), `keys.rs` (key set).
- Design: `docs/architecture/agent-computer.md` §5 and §8.
