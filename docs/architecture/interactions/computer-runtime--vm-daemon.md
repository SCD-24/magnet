<!-- generated:start edge:computer-runtime→vm-daemon -->
# Interaction: Agent VMs → In-VM Daemon

- **Participants:** `computer-runtime` → `vm-daemon`
- **Transport:** `gRPC mTLS, SPIFFE (Desktop: EnsureDesktop, StopDesktop, StreamDesktop, SetControl, AgentInput; sole caller)`
<!-- generated:end edge:computer-runtime→vm-daemon -->

## Contract

The `Desktop` service is defined in `proto/vmdaemon/v1/desktop.proto`. Its rpcs:
- `EnsureDesktop` and `StopDesktop`: per-agent desktops.
- `StreamDesktop`: the RFB bytes of an agent's `vnc.sock`, relayed for the live view.
- `SetControl`: computer-runtime pushes every control lock change.
- `AgentInput`: one mouse or keyboard action, run as the agent's Linux user. It is refused with `FAILED_PRECONDITION control_held_by_user` while the user holds the lock.

computer-runtime is the **only** caller. It sends an agent action only after Policy Guard has allowed it.

## Auth

mTLS with SPIFFE ids. The daemon admits only computer-runtime's id (`COMPUTER_RUNTIME_WORKLOAD` in `services/vm-daemon/src/api.rs`). TLS material comes from `VM_DAEMON_TLS_*`. Each VM's daemon has its own id under `/vm/<vm_id>`. computer-runtime accepts calls from a daemon only for that daemon's own VM (`check_vm_caller` in `services/computer-runtime/src/api.rs`), for example for `/shared` sync.

## Flow

1. On `EnsureRunning`, computer-runtime calls `EnsureDesktop` for the agent.
2. When a viewer connects, `OpenStream` from platform-api becomes `StreamDesktop`.
3. Lock changes from `control.rs` are pushed with `SetControl` (`lifecycle.rs`).
4. Agent input arrives as `AgentInput`, after a guard allow. Wiring agent input end to end is part of #194.

## Code

- computer-runtime: `services/computer-runtime/src/desktop.rs` (daemon client), `lifecycle.rs`, `control.rs`.
- vm-daemon: `services/vm-daemon/src/api.rs`, `desktop.rs`, `stream.rs`.
- Design: `docs/architecture/agent-computer.md` §5 and §8.
