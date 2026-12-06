# Agent computer: live view, user takeover and the shared folder

Status: accepted (owner decision, Oct 16 2026). Tracks #95. Owner: Magnet Architect. Updated Nov 5 2026 to match what has merged.

## 1. Summary

Each user gets **one VM**. Inside it, every agent has its **own desktop, home folder and browser profile**, running as a separate Linux user. All agents on the VM can read and write one **shared folder, `/shared`**. The VM **sleeps when idle** and **wakes on demand** from a snapshot. A sensitive agent can be given **its own isolated VM**, which has no `/shared` unless the user turns it on.

The user watches an agent's desktop in the Computer tab through a **stream gateway in platform-api**. They can **take over** with a control lock that pauses the agent, and hand control back. The browser never connects to the VM directly. The VM holds no credentials; the only private key in it is its own mTLS key. It has no network interface, and its internet traffic leaves only through the Egress Proxy (§10).

**Implementation status:**

| Area | State | Where |
|---|---|---|
| `/shared` store, audit and REST | built (#125, #126) | `computer.shared_file` (`0026_shared_files.sql`), bucket `magnet-shared` (`packages/db/src/shared-files-core.ts`), `/v1/shared-files` |
| Shared Files UI | built (#96) | `apps/web-app/src/files/` |
| Lifecycle state machine | built (#127) | `services/computer-runtime/src/lifecycle/`, `idle.rs`, `services/computer-runtime/src/driver/`; `0028_computer_vm.sql` |
| Per-agent desktops | built (#128) | `services/vm-daemon/src/desktop.rs`, `shared.rs` |
| Live view tickets and gateway | built (#129, #195) | `services/platform-api/src/computer.ts`, `computer-stream.ts`; `0041_computer_live_view.sql` |
| Control lock | built (#130), including the Policy Guard block. Take-over follow-ups built (#194): lock changes pushed to open streams, input only from the tab that took over, agent input refused by vm-daemon while the user holds the lock, except `list_programs`, `program_logs`, `stop_program` and `keep_program_awake` | `services/computer-runtime/src/control.rs`, `services/platform-api/src/computer-control.ts`, `computer-control-feed.ts`; `0034_control_lock.sql`, `0046_computer_view_session_input.sql` |
| Shared VM by default, per-agent `isolated`/`shared_enabled` | built (#180). Placement is resolved inside computer-runtime (#224) | `computer.agent_settings` (`0037_computer_agent_settings.sql`), `Placement::resolve` in `services/computer-runtime/src/settings.rs` |
| Agent writes to `/shared` | built (#181) | `PutSharedFile` / `CommitSharedFile` / `MoveSharedFile` / `DeleteSharedFile` / `ListSharedChanges` in `proto/computer/v1/computer.proto` |
| In-VM `/shared` sync | built (#183) | `services/vm-daemon/src/sync.rs` |
| Computer tab UI | built (#172), view-only live view | `apps/web-app/src/` (Computer tab) |
| Real VM driver | built (#184): Firecracker on KVM hosts. One Firecracker process per running VM, started by the jailer when one is configured (Compose does), each jailed VMM in its own empty network namespace, vsock as the guest's only link to the host, snapshot hibernate and restore, and archive to a cold-storage directory. `VM_DRIVER` selects `firecracker` or `fake` (the in-memory driver, and the binary's default). Compose runs `firecracker` unless `.env` sets `VM_DRIVER=fake`; `scripts/dev-all-services.mjs` (unless `.env` sets `VM_DRIVER`), the full-stack E2E workflow and Helm (`computer.vmDriver`, default `fake`) run the fake. The contract test against real VMs builds only with the `firecracker-it` feature, and `scripts/test-integration.mjs` runs it only when `INTEGRATION_CARGO_FEATURES` names that feature. E2B or Modal may follow as an optional managed adapter | `services/computer-runtime/src/driver/firecracker/`, `services/computer-runtime/src/driver/fake.rs`, `VM_DRIVER` in `services/computer-runtime/src/config.rs`; `services/computer-runtime/tests/driver_firecracker.rs`; image: `scripts/agent-vm-image.sh`, `deploy/agent-vm/firecracker/README.md` |
| Per-agent egress and network deny | built (#185): the guest has no network interface; its traffic reaches the Egress Proxy over vsock, attributed to the VM, user and agent, and the proxy's destination gate asks Policy Guard (§10) | `services/egress-proxy/src/vm/`, `services/egress-proxy/src/proxy/vm_tls.rs`, `vm_serve.rs`, `vm_intercept.rs`; `services/vm-daemon/src/relay.rs`, `peer_uid.rs`, `transparent.rs`, `netsetup.rs` |
| Overview text update | done (#186) | `docs/architecture/overview.md`, `docs/domain/glossary.md`, interaction docs |

This doc replaces the "one persistent microVM per agent" line in `docs/architecture/overview.md` (Agent VMs section) and the glossary. Both are generated blocks, which the docs generator writes from the architecture canvas; `docs/system-level.yml` holds no component text.

## 2. Requirements

From #95, Design's take-over comment, QA's criteria and the owner's decision:

1. One VM per user. Separate desktop, home and browser profile per agent.
2. `/shared` is read-write for every agent desktop on the user's VM. It survives sleep, wake and snapshots.
3. Every write, rename and delete in `/shared` is recorded in the event log. Agent changes are recorded as `untrusted` with source `agent:<id>`, and user changes as `user` with source `user:<id>`.
4. Users upload and download `/shared` files through platform-api, never by reaching the VM.
5. Agents can't read each other's homes or browser profiles. No secrets go in the VM or in `/shared`.
6. All egress goes through one controlled exit point (the Egress Proxy).
7. No user can ever reach another user's VM, desktop, stream or `/shared`.
8. Live view: only the owning user can watch, and only the selected agent's desktop is shown.
9. Control lock: one driver at a time. The agent issues no input while the user drives, and every handoff is logged. For background programs in the default and `display` modes this holds by construction (§5): no desktop display, no unix sockets and their own PID namespace. It stays open in the first three places below. The fourth is a known follow-up of the hold itself:
   - In-flight actions finish: an `exec` already running when the user takes over continues until its timeout (600 s at most), and a `type` in progress types its whole text (`a_running_exec_finishes_after_the_user_takes_over_and_new_input_is_refused`, `a_running_type_finishes_its_whole_text_after_the_user_takes_over` in `services/vm-daemon/src/desktop/input_tests.rs`). The `exec` runs on the desktop's display with the desktop's X cookie (`DISPLAY`, `XAUTHORITY` in `services/vm-daemon/src/desktop/exec.rs`), so it can reach the desktop. Unlike a program, it has no isolation from the display.
   - Desktop programs: a `start_program` with `desktop: true` runs on the agent's real desktop display with the desktop's X cookie and may create unix sockets, so it keeps running while the user drives. Every start asks the user: the built-in always-ask in `services/policy-guard/src/eval/builtin.rs` (`is_desktop_start_program`) applies even under a standing rule, it cannot be converted into a standing rule (`services/policy-guard/src/api/convertible.rs`), and the approval card says "This program can use your desktop." (`apps/web-app/src/chat/ApprovalCard.tsx`). The blocked set is unchanged and includes read-only computer actions (`control_held_by_user_still_blocks_a_computer_read` in `services/policy-guard/src/eval/tests/computer.rs`).
   - Shared VM (known follow-up): "held" means the held agent. Only the held agent pauses; another agent on the same VM keeps working (`while_one_agent_is_held_another_agent_on_the_shared_vm_keeps_working` in `services/computer-runtime/tests/control.rs`). Its action runs `ensure_running`, which can renew or reset the VM during the hold and so end the held agent's desktop and programs (`another_agents_action_resets_the_shared_vm_for_renewal_during_a_hold`, same file). No test covers a sub-agent's child task while the parent's agent is held.
   - Delegation (known follow-up): a held delegated task is cancelled by its coordinator after 60 minutes (`DELEGATION_WAIT_MINUTES` in `packages/runtime-contracts/src/delegation.ts`), before the 2-hour control wait ends, so it never gets the "user still has control" result (`CONTROL_STILL_HELD_TEXT`). The delegation timeouts are unchanged. No test covers it.
10. Idle sleep and wake keep files and logins intact.
11. Isolated-VM option: no `/shared` unless the user grants it explicitly.

## 3. Options considered

| | A. VM per agent, suspend/resume (Dev's preference) | **B. VM per user, per-agent desktops (chosen)** | C. Hibernate-when-idle (middle path) |
|---|---|---|---|
| What | Every agent gets its own microVM, which is snapshotted and suspended when idle | One microVM per user. Each agent is a Linux user with its own X display, home and Chromium profile | Either A or B, but idle VMs are written to disk and fully stopped (no memory held) instead of paused |
| Cost | Highest: N VMs per user, with base memory (~300–500 MB) and disk counted N times, even if each is paused most of the time | Lowest: one base OS, one Chromium binary cache, and one disk. Extra cost per agent is roughly one browser's memory while it's active | Lowest when idle (disk only). The same as A or B when running |
| Isolation | Strongest: a hypervisor boundary between agents | Agents share a kernel; separation comes from Unix users, namespaces and file modes. Cross-user isolation is still a hypervisor boundary, which is the boundary that matters most | Same as A or B |
| Cold start | Resume from a snapshot in ~1–3 s per agent | Waking the user's VM takes ~1–3 s once. After that, each agent desktop starts in under 1 s | Restoring from disk takes ~5–20 s, depending on memory size and storage |
| Shared files | Need a network share or sync between VMs | A local directory (`/shared`) with a group permission | Same as A or B |
| Shared logins | None, since each VM has its own profile. The user signs in once per agent | Possible later (one profile shared on purpose), but **not in v1**. Profiles are per agent by default | Same as A or B |
| Ops | Many small VMs to schedule and snapshot | Fewer, larger VMs, and a per-user bin-packing problem | Adds snapshot-storage tiering |

**Decision:** B is the default. C is used as the deep-idle stage of B's lifecycle (§4): a VM that is paused for a short idle period is then fully hibernated to disk. A, a VM per agent, survives as the **isolated VM option** for sensitive agents. So Dev's suspend/resume path is built anyway, and it is the same lifecycle code with `kind = isolated`.

Why B over A: cost grows with users rather than with agents, `/shared` is a plain directory, and the main isolation boundary (one user against another) stays a hypervisor boundary. The weaker boundary between agents of the same user is acceptable because those agents already act for the same person under the same Policy Guard rules. Agents that need more get option A.

## 4. VM lifecycle

There is one `computer.vm` row per VM (`kind = shared | isolated`). Each VM is owned by one user, and an isolated VM is also tied to one agent.

```
             provision                     idle 10 min            idle 2 h
  (none) ─────────────▶ starting ──▶ running ──────────▶ paused ─────────▶ hibernated
                           ▲            ▲  │ ▲              │                  │
                           │            │  │ └──── wake ────┘                  │
                           │            │  └──── error ────▶ failed            │
                           │            └──────────── wake (restore) ──────────┘
                           └───── reset (wipe to image; keeps /shared) ── any
                                         30 days hibernated ──▶ archived (disk snapshot only)
```

- **starting:** boot from the base image, then mount the user's persistent disk (`/home/*` and the browser profiles). `/shared` is synced as described in §6.
- **running:** at least one agent desktop is active, the user is watching, or a task holds a computer lease.
- **paused:** the VMM keeps the guest suspended in memory and nothing executes. No snapshot is written. Resuming takes about 1–3 s.
- **hibernated:** memory and disk are written to object storage and the VM is fully stopped. Restoring takes about 5–20 s.
- **archived:** the workspace volume and any hibernation snapshot are moved to cold storage. The next wake brings them back, restores the snapshot if there is one and its identity is not due for renewal, and cold-boots from the image otherwise.
- **failed:** a terminal error. The user sees "offline" and can reset.

**What wakes a VM:**
- A task that needs a computer tool. The agent worker calls `ExecuteComputerAction`, and computer-runtime wakes the VM and the agent's desktop itself (`ensure_running` and `ensure_desktop` in `services/computer-runtime/src/lifecycle/`) before forwarding the action. The caller never calls `EnsureRunning` for this. The runtime wakes the VM on a detached task and waits up to `VM_CLAIM_TIMEOUT_SECS` for it to be RUNNING before it claims the decision, so the decision's age is judged when the call arrives. If the VM is still not RUNNING by then, it answers `UNAVAILABLE` `vm_not_ready` and consumes no approval; the agent worker retries twice, 5 s apart. File actions need no VM.
- Deadlines: the agent worker allows one computer action `COMPUTER_ACTION_TIMEOUT_MS` (default 330 s, which must exceed `VM_CLAIM_TIMEOUT_SECS`) and one file action 60 s. platform-api puts a 5 s deadline on unary computer-runtime calls; `OpenStream` has none.
- A user opening the live view.
- A user taking over.

Uploading to `/shared` does **not** wake the VM, because files are stored platform-side (§6).

**Idle** means no input from an agent or the user, no open stream and no active lease for N minutes. The default is 10 minutes. Idle detection lives in computer-runtime, not in the VM. Two exceptions, both for background programs (§5). A running VM is not paused while the owner of a background program on it has an unfinished task and the daemon reports a running program. It is also not paused while the daemon reports running a program with a keep-awake check time that is not yet due, is due but not yet asked, or was asked less than the grace time ago (`PROGRAM_KEEP_AWAKE_GRACE_SECS`, 15 minutes by default). An owner whose programs must stop never holds the VM.

Every state change appends a `computer.state_changed` event (trust `system`, source `computer-runtime`). The Computer tab shows these states directly: asleep, waking (with an estimate taken from the restore path), agent driving, you driving, offline.

## 5. Per-agent desktop isolation inside the VM

There is one Linux user per agent (`agent-<agent_id_lowercase>`, uid ≥ 20000), created by vm-daemon on first use:

| Path | Owner / mode | Notes |
|---|---|---|
| `/home/agent-<id>` | `agent-<id>:agent-<id>` `0700` | Private home; nobody else can traverse it |
| `/home/agent-<id>/.config/chromium` | inside the home | Per-agent browser profile (cookies, saved sessions) |
| `/shared` | `root:shared` `2770` (setgid) | Every agent user on a shared VM is a member of the `shared` group. The default ACL `g::rwX` keeps new files group-writable |
| `/run/magnet/agent-<id>/vnc.sock` | `agent-<id>` owner-only (`0700`, from umask 077) | The desktop's VNC socket. Only vm-daemon (running as root) reads it |

- Each agent gets its own display (`Xvfb :<n>`), a window manager, Chromium (driven over CDP by the agent's tools) and `x11vnc` bound to the unix socket above, never to TCP.
- Desktops run in separate systemd slices with memory and CPU limits, `ProtectHome=tmpfs` except for their own home, `PrivateTmp=yes`, and `NoNewPrivileges=yes`. No agent user has sudo.
- vm-daemon is the only process that runs as root. It accepts calls only from computer-runtime, which sends an agent action only after Policy Guard has allowed it, and it runs each action as the target agent's user.
- We looked at a container per agent inside the VM. Systemd slices give the same separation at lower cost, and keep `/shared` a plain bind mount. That leaves containers as a fallback if hardening turns out to need them.

**Wakes of other agents.** `list_wakes` and `cancel_wake` act on the caller's own pending wakes. With an optional `agent_id` they act on the pending wakes of one other agent of the same user, but only where the caller may delegate to it: the room lead for the other members of its room, otherwise an agent in its `collaboration.can_delegate_to` (`may_delegate_to` in `services/policy-guard/src/eval/room_delegate.rs`). The Policy Guard decides from the authenticated agent and task (`wake_gate` in `services/policy-guard/src/api/decide.rs`), never from model text; a refusal is the block `wake_target_not_allowed`, the same for an agent that does not exist, and the argument is bound into the action hash, so computer-runtime applies only the id the Guard allowed. A cancel of another agent's wake is not taint-exempt: a task that read outside content must be approved. Only pending wakes of the request's user can be cancelled (a fired, cancelled or foreign wake answers `wake_not_found`); the cap values and the sweep are unchanged. The cancel is logged with both agents (`wake cancelled by another agent`) and its `computer.action_executed` event names the caller and task; the owning agent is not told. The list marks the notes as untrusted agent-written text.

**Background programs.** An agent can run long-running commands (servers, daemons) that outlive the call that started them, through the `start_program`, `list_programs`, `program_logs`, `stop_program` and `keep_program_awake` actions of `computer@1` (`services/vm-daemon/src/desktop/programs.rs`, `programs_unit.rs`).
- **Unit:** each program is a transient systemd unit in its own PID namespace. `start_program` has three display modes: none (the default), `display` (its own hidden, TCP-only Xvfb) and `desktop` (the agent's real desktop display). In the two non-desktop modes the unit sits in the child slice `magnet_agent_<id>-programs.slice`, has no desktop display and cannot create unix sockets. In `desktop` mode the unit sits in the agent slice, not the programs slice, gets the desktop's `DISPLAY` and X cookie, may create unix sockets, and has its own `MemoryMax` of half the agent slice's `MemoryMax` (`desktop_program_memory_max`; 768M if that value is not `{n}G` or `{n}M`). Every mode holds no capabilities and has `NoNewPrivs`. A program does keep the agent's uid, so it can read and write the home, the browser profile included.
- **Limits:** at most 5 programs per agent, finished ones included (a start evicts finished ones); `MemoryMax` 768M by default for all of an agent's programs together, no swap; `TasksMax` 128 per unit; the name is at most 32 characters and the command at most 4,096. Output goes to a log in `~/.magnet-programs`, capped at 4 MiB per file with one older file kept.
- **Ports:** a program listens on loopback ports 41000–48999. vm-daemon sets `net.ipv4.ip_unprivileged_port_start` to 41000, which puts a floor under every agent's binds, and moves the VM-wide ephemeral range (`net.ipv4.ip_local_port_range`) to 49000–60999 first, because the kernel refuses a floor above the range. `start_program` is refused unless both read back. Only the floor is enforced: a program can still bind above 48999 or on a non-loopback address. Loopback is not per-user, so agents on a shared VM can reach each other's program ports.
- **Owner rows:** before a start reaches the daemon, computer-runtime records the agent in `computer.vm_program_owner` (`0102_program_owners.sql`; one row per VM and agent). The idle loop reads the rows to keep a VM awake (§4) and to stop programs when the agent is deleted, archived or placed on another VM. A row can outlive its programs; the idle scan asks the daemon and drops it when none runs.
- **Keep-awake check times:** a `start_program` with `keep_awake_minutes`, or a `keep_program_awake {name, minutes}` the daemon answers with a running program, records a check time in `computer.program_keep_awake` (`0137_program_keep_awake.sql`; one row per VM, agent and program name). Minutes outside the deployment's limits (`PROGRAM_KEEP_AWAKE_MIN_MINUTES`, 10 by default, to `PROGRAM_KEEP_AWAKE_MAX_MINUTES`, 1440 by default) are refused before anything reaches the daemon. While the program runs, the row keeps the VM awake (§4). When the check time comes and the owner has no unfinished task, the program sweep marks the row asked and appends one `computer.keep_awake_check_due` event (trust `system`) in one transaction. agent-runtime starts an unattended task for the agent in the thread of the task that started or last renewed the program (`services/agent-runtime/src/keep-awake-check-subscriber.ts`). The agent answers with `keep_program_awake`, which sets the next check time, or with `stop_program`. A check with no answer inside the grace time holds no more, so the VM pauses on the idle timer. A row goes with a `stop_program`, when its program is no longer running, with its owner row, and on a cold boot.
- **Stops:** computer-runtime stops an agent's programs itself (agent deleted or archived, placement changed) with the daemon RPC `StopAgentPrograms`, and asks `ListAgentPrograms` whether any still run (`proto/vmdaemon/v1/desktop.proto`). A third call, `GetProgramLogMarks`, answers the size and modification time of named program logs (metadata only, read as the agent's uid without following a symlink at the log's path), for keep-awake auto-renewal (`PROGRAM_KEEP_AWAKE_AUTO_RENEW_MAX`, off by default): a due check whose log changed is renewed by the minutes the agent last chose, up to the cap in a row (each renewal appends one `computer.keep_awake_auto_renewed` event, trust `system`, `0298_keep_awake_auto_renewed_event.sql`, in the transaction of the guarded update) and `PROGRAM_KEEP_AWAKE_AUTO_RENEW_TOTAL_MINUTES` (default a day) in all, with no model turn and no Guard decision, so it never exceeds what the agent chose through a Guard-evaluated action. Neither takes a Guard token, because no action is in hand and the agent may no longer exist, and only the computer-runtime peer may call them (`services/vm-daemon/src/api.rs`).
- **Sleep and boot:** pause and hibernate freeze programs. A cold boot ends them and leaves their logs in the home.

## 6. `/shared`: layout, permissions and audit

**Source of truth is platform-side, not the VM disk.** The files live in object storage (MinIO in dev; `docker-compose.yml` service `minio`) under `shared/<user_id>/<path>`, and there is one index row per file in `computer.shared_file`. That means:
- uploads and downloads work while the VM is asleep, or before any VM exists, so Design's #96 can ship first;
- files survive sleep, hibernation, reset and archive by construction;
- every change goes through one writer that can append the audit event in the same transaction.

**In the VM**, vm-daemon keeps `/shared` in sync with the store (`services/vm-daemon/src/sync.rs`, #183):
- It pulls `ListSharedChanges` after a persisted cursor (`/var/lib/magnet/shared.cursor`; beside it `shared.index` holds the last-seen server version per path and `shared.diverged` the server versions not applied locally) on start, on wake, and every 30 s, and writes changes to disk as root with group-writable permissions.
- It watches with fanotify (falling back to inotify), and pushes each closed write, rename or delete to computer-runtime as `PutSharedFile` + `CommitSharedFile`, `MoveSharedFile` or `DeleteSharedFile` (#181). The push is attributed to the agent user that made the change, using the writing process's uid. The daemon's own pull writes are not echoed back as uploads.
- Content moves through presigned URLs, not through the Egress Proxy. On a Firecracker VM, vm-daemon sends these requests to a root-only unix socket (`/run/vm-daemon/object-store.sock`) that is relayed over vsock port 4243 to the one object-store address the host configures (`services/vm-daemon/src/transport.rs`; `FIRECRACKER_OBJECT_STORE_ADDR` in `services/computer-runtime/src/driver/firecracker/config.rs`).
- Conflicts resolve as last writer wins on `version`. The losing local copy is uploaded as `name (conflict <agent>).ext` unless the server refuses it (over quota, name too long, too large, no free name); then the server version is recorded as diverged and the local file is kept unchanged.

**Layout:** a flat user namespace. The UI shows folders; paths are normalised and must not contain `..` or control characters (stored paths have no leading `/`; in `files` tool calls a leading `/` on read, list, grep, glob, write and delete addresses the shared root, and a plain path is the agent's own folder). Root writes count against the user quota only. Limits: 1,024 bytes per path, 100 MB per file, and a 5 GB quota per user (configurable). There is no per-agent subfolder by default, but agents may create one.

**Permissions:**
- On the platform side, RLS on `app.user_id` covers both the index row and the event.
- In the VM, the `shared` group described in §5.
- An isolated VM does not mount `/shared` unless the agent's `shared_enabled` is true. Only the user can set it, through `PUT /v1/agents/{id}/computer/settings` (`computer.agent_settings`, #180).

**What a delete does to the stored object (read from the code at `478be9df`, #1430).** The index row is always removed. Whether the bytes in the `magnet-shared` bucket are removed depends on both the object key (set by whoever wrote the file) and the path that deletes it. The first three rows are the cases where the writer and the deleter are the same kind; the fourth crosses them:

| Written by | Object key | After the row is deleted |
|---|---|---|
| The web UI or platform-api REST (`putSharedFileDetailed`, `packages/db/src/shared-files.ts`) | `<user_id>/<ulid>` (`buildPlan`) | `deleteSharedFile` removes the object after commit, because `isDiscardable` (`packages/db/src/shared-files-core.ts`) holds: the key is not content-addressed and no row points at it. A failed removal is only reported to `onOrphan` (`shared_files.orphaned_object` warning in `services/platform-api/src/shared-files-service.ts`) and the object stays. |
| A VM, through `PutSharedFile` + `CommitSharedFile` (vm-daemon sync) | `shared/<user_id>/<agent_id>/<sha256>` (`object_key` in `services/computer-runtime/src/presign.rs`) | The object is **kept**. `DeleteSharedFile` (`remove` in `services/computer-runtime/src/pg/shared.rs`) deletes the row and writes the event, and never asks the object store to delete anything. |
| An agent's `files` tool write (`write` in `services/computer-runtime/src/files.rs`) | `shared/<user_id>/<ulid>` | The object is removed: `discard_of` (`services/computer-runtime/src/pg/files.rs`) returns the key, because it is not content-addressed and no row uses it, and `discard` deletes it. |
| A web or REST write outside `uploads/`, **deleted or overwritten from a VM** (vm-daemon sync) | `<user_id>/<ulid>` | The object is **kept**. `refuse_upload` (`services/computer-runtime/src/files/attachment.rs`) only blocks paths under `uploads/`, so a web-written file elsewhere can still be deleted or overwritten by VM sync. `remove` and `commit` in `services/computer-runtime/src/pg/shared.rs` never discard the superseded or removed object, whatever its key. |

The same applies when a write replaces a file: a web or `files`-tool write that replaces a file removes the superseded object (when its key is not content-addressed), and a VM sync write that replaces a file keeps the superseded object, whoever wrote it. A key counts as content-addressed when it matches `shared/<user>/<agent>/<64 lowercase hex>` (`CONTENT_ADDRESSED_KEY_RE` in `shared-files-core.ts`, `is_content_addressed` in `presign.rs`). Such an object is never removed inline because identical bytes from one agent share one key, and a VM can reference it before its row exists.

So today, after a delete, the bytes stay in the bucket whenever the delete or overwrite went through VM sync (a file written from a VM stays at `shared/<user_id>/<agent_id>/<sha256>`, and a web-written file at `<user_id>/<ulid>`). They are removed when a web or REST delete, or a `files`-tool delete, removes a file whose key is not content-addressed. A file written through the web UI therefore loses its bytes only if it is deleted through the web or REST path, not if a VM deletes it. Nothing in this repository removes a kept object later: a search of the services and packages at this commit found no sweep or garbage-collection job, and the deploy files set no bucket lifecycle rule (an operator could set one outside this repository; that was not checked). A kept object has no index row, so neither the UI nor the sync feed lists it.

Since migration 0305 the paths that drop a reference also record it: web delete and overwrite (`deleteSharedFile`, `putSharedFileDetailed`), the `files` tool's delete and overwrite, and VM sync's remove and overwrite-commit each upsert a `computer.shared_object_release` row for the old object key (`released_at` is the database clock) in the same transaction and under the same per-user lock as the change, also when the object is kept. Migration 0306 adds `delete_after` (the database clock plus a 7-day window, set by the column default and moved forward by every repeated release) and `computer.users_with_due_releases`. computer-runtime has the sweep for these rows (`shared::sweep_releases`, `PgStore::discard_release`): per key, under `lock_user` (never waiting for it), it re-reads the row, re-checks `computer.shared_file` for the key, checks the key's own prefix in code, deletes the object while still holding the lock, then deletes the release row. Every run first asks the bucket for its versioning state (`GetBucketVersioning`, allowed to the computer-runtime MinIO user only) and **refuses to run, deleting nothing, unless the answer is a `VersioningConfiguration` document without a status** (`Enabled`, `Suspended`, an error, a redirect, an empty body or any other document all refuse), because on a versioned bucket a delete only adds a delete marker and the bytes stay; the refusal is logged with the state only, never a bucket, key or path, and the request's error text carries no URL. A delete with no clear result (a timeout, a reset connection, a 5xx, a 408 or a 429) may still be carried out by the store after the lock is free, so migration 0308 adds `delete_attempted_at`: the sweep sets it on the row and commits, and `PgStore::commit` answers `ObjectMissing` for a key with a marked row that no file references, without asking the store, until a later run deletes the object (a 2xx or a 404) and removes the row; a clear refusal (another 4xx) marks nothing and clears nothing. Migration 0309 adds `computer.shared_release_health(integer)` (SECURITY DEFINER, executable by `computer_service` only), which returns five counts over all tenants' release rows and no key or user id; the sweep reads it at the start of every run, also a run that then refuses on versioning, and logs it. The alert is **log based**: no metrics exporter exists in computer-runtime (the chart has only `prometheusrule-temporal-payload.yaml`), so a gauge would be a new component. Match the warning `shared release mark not cleared` (a `delete_attempted_at` mark older than 24 hours: the key stays refused to VM commits until a sweep run gets a clear answer) and the warning `shared release sweep stalled` (a release overdue for more than 2 days). Runbook: HEAD the key; a 404 is a clear answer, so let the next run clear it or delete the row under `lock_user`; never clear a mark by hand without a clear answer from the store. The orphan backfill (`shared::backfill_orphans`) lists the bucket with `ListObjectsV2` and inserts a release row, `ON CONFLICT DO NOTHING`, for every object of one of the three writer key shapes that is at least 24 hours old (the store's `LastModified` against the database clock) and that no `shared_file` row of the named user references; it never deletes (only the sweep does), skips `step-checkpoints/`, counts and leaves every other key, passes the same bucket-versioning guard on every run, and **defaults to a dry run** that writes nothing. **Deleting an agent releases its own folder (#1430 D1).** `DELETE /v1/agents/:id/permanent` runs `releaseAgentFolder` (`packages/db/src/shared-files-agent.ts`) first in its cleanup transaction, as `platform_api_files`, under the same per-user lock: it first re-checks, with `computer.agent_programs_should_stop` (executable by `platform_api_files` since migration 0311, one boolean, tenant-checked, no agent data), that the agent is still archived, and answers 409 `not_archived` with nothing written when the user unarchived it after the first check; then it deletes the `computer.shared_file` rows under `agents/<agent>/`, upserts a release row for each of their object keys that lies under the user's own prefix (the 7-day `delete_after`), and appends one `shared_file.agent_folder_deleted` event (trust `user`; the payload is the agent id and counts only: `files`, `keys_released`, `keys_skipped`, where a skipped key is a legacy key outside the user's own prefix that gets no release row). **A deleted agent cannot write after the release:** the `files` tool's write and VM sync's commit and move (`PgStore::write`, `commit`, `rename`) first read `computer.agent_programs_should_stop` under the same per-user lock and refuse (`caller_not_allowed`) when the agent is archived or purged, and the release only runs for an archived agent, so a write either commits before the release takes the lock (and is released with the rest) or is refused. It does not call the object store, and it does not touch rows outside the agent's folder, so a file the agent synced into the shared root (its content-addressed key carries the agent id) stays; if a root row still references a released key, the sweep's re-check keeps the object. If any later step of the cleanup fails, the rows and releases roll back with it. Only the keys of rows that exist when the agent is deleted are released: objects of rows that were already deleted before are covered by their own release rows (0305) or by the R6 backfill. **Nothing calls the sweep or the backfill yet** (no schedule, no wiring in the service), so no object is removed because of these rows. **Retention is not decided.** The intended retention for deleted files (keep them for a set period, or delete both kinds) is under decision in #1430. This section describes the behaviour only; it is not a retention policy, and nothing here promises that a deleted file can be recovered or that it is gone. The difference is pinned by a unit test (`removes the object of a web upload but keeps a content-addressed VM object` in `packages/db/src/shared-files.test.ts`, no live store). It was read from the code and not run against a live server or object store.
**Audit events** (`event_log.event`):

| type | trust | source | payload |
|---|---|---|---|
| `shared_file.written` | `untrusted` (agent) / `user` (upload) | `agent:<id>` / `user:<id>` | `{path, size, sha256, version}` |
| `shared_file.moved` | same | same | `{from, to, version}` |
| `shared_file.deleted` | same | same | `{path, version}` |

File content is never put in event payloads, just as `agent.message` text is never put in its event. `computer.shared_file.last_actor` mirrors the latest event so that listing files needs no join, which gives Design's "last changed by" column.

**No secrets:** the platform puts no credentials in `/shared` or the VM. Files are untrusted data. When an agent reads them, they enter its context tainted, like any other untrusted input.

## 7. Live view streaming

**Protocol for v1:** RFB (VNC) over WebSocket, rendered with noVNC in the web app. It works through the existing HTTPS ingress with no TURN servers, and it is good enough for watching and for brief takeovers such as captchas or 2FA. **WebRTC** is the planned upgrade once latency matters. The ticket and gateway design stays the same.

**Path:** browser → `wss://<platform-api>/v1/computer/stream?ticket=…` → platform-api stream gateway → computer-runtime (mTLS, SPIFFE) → vm-daemon (mTLS, SPIFFE id per VM) → the agent's `vnc.sock`.

**Auth:**
1. The web app calls `POST /v1/agents/{id}/computer/view-ticket` with the user's normal bearer token.
2. platform-api checks that the agent belongs to the caller (`checkOwnership` in `services/platform-api/src/computer.ts`, which asks the registry `Agents.GetAgent` as the caller) and asks computer-runtime to `EnsureRunning`. computer-runtime resolves which VM hosts the agent from `computer.agent_settings`. platform-api waits until the VM is RUNNING (up to 120 s, else 503 with `Retry-After`) and only then issues the ticket, so its 60 s counts from issue. It returns `{ticket, expires_in: 60}`. The ticket is single use, HMAC-signed, and bound to the user, agent, VM and a random nonce.
3. The WebSocket upgrade must present the ticket within 60 s. The gateway checks the signature, expiry and replay (nonce store), and that the ticket's user matches the session cookie or token on the upgrade.
4. While the user does not hold the control lock, the gateway **drops all client input messages** (keyboard and pointer), so the stream is view-only. This is enforced server-side, not just in the UI.

**Shared state:** ticket redemption (the nonce) and open viewer sessions are stored in Postgres (`computer.view_ticket_redemption`, `computer.view_session`; `0041_computer_live_view.sql`, #195), not in memory. That way replay protection and the viewer cap hold across platform-api replicas.

**Limits:** at most 3 viewers per agent desktop (`COMPUTER_MAX_VIEWERS`). A stream closes when its ticket's user signs out. It is also closed when the agent is deleted or the VM goes to sleep; the client then shows "Waking…" and reconnects with a new ticket.

## 8. Control lock (user takeover)

There is one lock per agent desktop, stored in `computer.control_lock` (`0034_control_lock.sql`) and driven by `services/computer-runtime/src/control.rs` (#130). No row means the agent holds the lock at version 0. As built:

```
 agent ──take_over──▶ user ──hand_back / idle 5 min (warning 30 s before)──▶ agent
   │                   │ ▲
   │                   │ └──── viewer is back ────┐
   │                   └── last viewer left ──▶ handoff_pending ──60 s grace or hand_back──▶ agent
   └──request (agent asks)──▶ requested ──take_over──▶ user
                                  └── deny or 5 min timeout ──▶ agent
```

- **REST:** `POST /v1/agents/{id}/computer/control` with `{action, lock_version, viewer_id?}` (`services/platform-api/src/computer-control.ts`). Every change bumps the version, and a stale `lock_version` returns 409 `lock_conflict`.
- **The agent pauses while the user holds the lock.** The task workflow waits for the `controlReleased` signal (`CONTROL_RELEASED_SIGNAL`), and the task status is `awaiting_control` during the wait (`services/agent-runtime/src/workflows/control-wait.ts`). `services/agent-runtime/src/control-subscriber.ts` sends it on a `computer.control_changed` event whose `to` is `agent` and whose `from` is `user` or `handoff_pending`, to the agent's tasks in `running` or `awaiting_control`. Policy Guard also blocks computer tools with `control_held_by_user` while the lock is `user` or `handoff_pending` (§9), except `list_programs`, `program_logs`, `stop_program` and `keep_program_awake`, which pass the hold (`CONTROL_FREE_ACTIONS` in `services/policy-guard/src/eval/hard.rs`). computer-runtime and vm-daemon share that list as `CONTROL_FREE_KINDS` (`crates/token-verify/src/input.rs`). During a hold these four never wake, renew or reset the VM (`running_as_is` in `services/computer-runtime/src/lifecycle/action.rs`), and an expired guest identity fails the daemon call instead. If the user takes the lock between the Guard's allow and the execution, computer-runtime's `control_held_by_user` refusal parks the action the same way (`awaitControl` in `services/agent-worker/src/activities/tools.ts`). computer-runtime forwards agent input to vm-daemon as `AgentInput` (`perform` in `services/computer-runtime/src/lifecycle/mod.rs`), and vm-daemon refuses it with `control_held_by_user` while the lock pushed with `SetControl` is held by the user.
- **The wait.** Without a hand-back it is re-armed in 15-minute slices (`CONTROL_WAIT_MS` = 900 000 ms) up to 2 hours (`CONTROL_WAIT_TOTAL_MS` = 7 200 000 ms). After each slice it reads the lock holder (`readControlHolder` activity, which calls computer-runtime `GetControl`; `services/agent-runtime/src/control-holder.ts`, `activities.ts`). A lock already back with the agent at the entry read ends the wait at once. A wait that really waited uses no step round. A wait that ended at the entry read uses one, so a stale lock is bounded by the step-round cap. A step resumed after the wait starts its tool-round budget again. All of this is behind the Temporal patch `task-control-wait-rearm-v1` (`CONTROL_WAIT_REARM_PATCH`); older workflow runs replay the single 15-minute wait.
- **Unattended runs.** Triggers and routines wait the same way. After 2 hours still held the agent gets the second text below and the task goes on. When agent-runtime has no computer-runtime client it cannot read the lock, so the wait ends as still held after the first 15-minute slice (`sliceVerdict`). A hold never fails the task (`services/agent-runtime/src/workflows/control-wait.ts`). Known limits: a held delegated task is cancelled by its coordinator before the wait ends (§2, requirement 9, Delegation), and a second message in the same thread runs after the 15-minute turn wait while the first task is still held (`services/agent-runtime/src/workflows/turn-wait.ts`). No test covers either.
- **The parked call is dropped, never re-run.** On resume the agent gets one of two fixed tool errors (`controlWaitResult` in `services/agent-worker/src/activities/worker-outcome.ts`, `resumePending` in `services/agent-worker/src/activities/tools.ts`, texts in `packages/runtime-contracts/src/control.ts`). Control back: `CONTROL_RETURNED_TEXT`, "Not run: the user took control of the desktop before this action ran. Control is back with you. The user may have changed the screen, so take a screenshot and re-check before you continue. Do not assume your last action happened." Still held: `CONTROL_STILL_HELD_TEXT`, "Not run: the user still has control of the desktop. Do not retry computer actions now. Finish what you can without the computer and say that the rest waits for the user to hand back control."
- **Takeover marker.** A computer tool call refused because the user holds the lock is recorded as `tool.outcome` with `errorClass` `not_run:control_held` (`CONTROL_HELD_CLASS`, `isControlHeldOutcome` in `packages/runtime-contracts/src/control.ts`). Its status is `blocked` when Policy Guard blocks it (`blocked_error_class` in `services/policy-guard/src/api/record.rs`) and `error` when the worker ends a call that computer-runtime refused (`services/agent-worker/src/activities/tool-ended.ts`). There is no new status value. Rows written before this change have no marker.
- **Chat.** The web app shows such a tool line as "paused, you have control" instead of failed (`apps/web-app/src/chat/ToolProgressList.tsx`). The task line reads "Paused while you control the desktop (since 10:42). Hand back control to continue." (`pausedText` in `apps/web-app/src/chat/failureCopy.ts`). Both are derived in the client from `computer.control_changed` plus the marker. "Since" is the take-over event's `occurred_at` (`apps/web-app/src/chat/controlPause.ts`, `toolProgress.ts`). Known limit: a page reload during a hold loses the paused state. The chat's history load (`GET /v1/threads/{id}/events`, `THREAD_EVENTS_SQL` in `services/platform-api/src/events.ts`) returns neither `computer.control_changed` (it carries no thread id) nor `tool.started` / `tool.outcome`, so the hold cannot be rebuilt from history. The task line shows as working until the hand-back, and a new take-over pauses it again only after a new takeover outcome.
- **Ways back.** The three ways back to the agent (hand back, 5 idle minutes with a warning 30 s before, 60 s after the last viewer left) are unchanged, as in the diagram.
- **Brain.** `services/memory-engine/src/brain/signals.ts` skips outcomes with the marker when judging check results. It uses a local twin of `CONTROL_HELD_CLASS` in `brain/candidates.ts`, because memory-engine does not depend on `@magnet/runtime-contracts`. It keeps the `takeover` correction signal: a take-over at most `TAKEOVER_AFTER_ACTION_MS` (120 s) after the task's last action (`brain/thresholds.ts`).
- **Audit:** every transition appends one `computer.control_changed` event.
- **Live view (#194):** lock changes reach open streams by push, through a Postgres LISTEN/NOTIFY feed (`services/platform-api/src/computer-control-feed.ts`). With the feed wired, the gateway re-checks only every 15 s as a safety net; without a feed it re-reads the lock every 3 s (`COMPUTER_POLL_INTERVAL_MS` in `computer-stream.ts`). A `take_over` that carries the tab's `viewer_id` records that tab as the only input holder (`0046_computer_view_session_input.sql`); a second tab's `take_over` gets 409 and stays view-only.

## 9. Policy Guard and audit integration

- Computer tool actions (browser, shell, file): the agent worker asks Policy Guard to decide (allow, deny or approval). Only after an allow does the agent worker call computer-runtime (`ExecuteComputerAction` for `computer@…`, `ExecuteFileAction` for `files@…`, via `services/agent-worker/src/computer/client.ts`), and computer-runtime is the only caller of vm-daemon. agent-runtime has no Computer client. **Policy Guard never calls the VM**, the same way the runtime performs storage writes elsewhere only after guard approval.
- **Built, in Policy Guard:** for `computer@…` tools, Decide reads `computer.control_lock` (`services/policy-guard/src/store/control.rs`) and blocks at the hard stage with `control_held_by_user` while the user drives, without asking the user (`src/eval/hard.rs`). `list_programs`, `program_logs`, `stop_program` and `keep_program_awake` skip only this check; the grant, destination, spend and approval checks still run.
- **Built, in computer-runtime:** it never trusts the caller. It first reads the agent's input lock (`execute_action` in `services/computer-runtime/src/lifecycle/mod.rs`). Then, in one transaction, it re-reads the Guard's decision (`decision_id`), requires an unexpired ALLOW (TTL `COMPUTER_DECISION_TTL_SECS`, default 60 s) whose user, agent, task, request and tool_ref match, whose Action Hash equals the one recomputed from the request, and which was not executed before, and claims it. A user-held lock seen in that earlier read also refuses, except for the three control-free actions (§8). Refusals are `decision_not_found`, `decision_not_allowed`, `decision_expired`, `decision_mismatch`, `decision_used` or `control_held_by_user`. The lock is not re-read inside the claim transaction; the VM daemon checks it again when the input arrives and refuses with `control_held_by_user`. A replay of an executed decision answers `already_executed` with the recorded summary and appends nothing.
- **Audit of actions:** a refusal at the claim appends `computer.action_refused` with its reason. After a claim, the call appends `computer.action_executed` (for a file action, also on an expected `{"error": code}` failure), or `computer.action_refused` with reason `execution_failed` when the action could not be carried out (for example `vm_not_running`, `input_rejected` or the daemon's lock refusal). Events never carry the arguments. Checks that run before the claim append nothing: `PERMISSION_DENIED` for a caller other than agent-worker, `INVALID_ARGUMENT` for an id that is not a ULID, `arguments_not_canonical_json` or `unsupported_action`, and `UNAVAILABLE` with `actions_unavailable` or `files_unavailable`.
- **Planned (D1/D1b), not built:** Policy Guard will issue a signed Ed25519 Execution Token stating the agent, the Action Hash, the destination, the credential handle and an expiry. The agent worker carries it to computer-runtime, which verifies it (D1). The VM daemon verifies it again on its own, since it needs only the public keys (D1b). Today the decision re-check above is the gate.
- User actions in the live view are **not** proposed to the guard. They are the user acting directly. We record the takeover and hand-back, but not keystrokes.
- An isolated VM's `shared_enabled` toggle is a user-only setting, written through platform-api and recorded as `computer.settings_changed`.
- SPIFFE ids are `spiffe://magnet.local/<workload>`. computer-runtime (`services/computer-runtime/src/config.rs`) admits `/platform-api` and `/agent-runtime` on the lifecycle, settings read, control and stream RPCs (`ALLOWED_CALLERS`), only `/platform-api` on `UpdateComputerSettings` and `RestartToApply` (the root-switch step-up check lives in platform-api, so no other caller may save settings), only `/agent-worker` on `ExecuteComputerAction` and `ExecuteFileAction`, and only `/vm/<vm_id>` (equal to the request's `vm_id`) on the shared-file RPCs. That `spiffe://magnet.local/vm/<vm_id>` id is what computer-runtime admits; computer-runtime mints it itself. On every cold boot of a Firecracker VM it creates a new key and a 30-day leaf with that SAN URI, signed by the `vm-issuer` intermediate CA (`VM_ISSUER_CA_CERT`, `VM_ISSUER_CA_KEY`; signed by the dev CA, `scripts/dev-all-tls.mjs`), and writes it to a read-only config drive the guest mounts at `/etc/magnet` (`services/computer-runtime/src/driver/firecracker/identity.rs`). A restore keeps the leaf the guest booted with, so a VM whose leaf expires within 2 days is cold-booted instead of restored, and a running or paused one is reset the next time it is ensured (`services/computer-runtime/src/driver/firecracker/renewal.rs`). SPIRE's node attestor is `x509pop` (`infra/spire/server.conf`, `infra/spire/agent.conf`). Only computer-runtime may call vm-daemon (`COMPUTER_RUNTIME_WORKLOAD` in `services/vm-daemon/src/api.rs`).

## 10. Egress

- **No network interface.** A Firecracker guest has no network device. A jailed VMM runs in its own empty network namespace `mgn-<vm_id>`, with no tap (`services/computer-runtime/src/driver/firecracker/net.rs`; `FIRECRACKER_NETWORK`, on by default, needs the jailer). The guest's only links to the host are vsock ports (`services/computer-runtime/src/driver/firecracker/vsock.rs`).
- **vsock ports.** computer-runtime dials vm-daemon on guest port 4231. Each guest-to-host port is relayed to one fixed host target, and a port with no target has no relay (`services/computer-runtime/src/driver/firecracker/relay.rs`, `config.rs`): 4241 to computer-runtime's own gRPC (the `/shared` sync RPCs), 4212 to the Egress Proxy's VM listener over mTLS (`FIRECRACKER_EGRESS_PROXY_ADDR`), and 4243 to the object store over plain TCP (`FIRECRACKER_OBJECT_STORE_ADDR`, §6).
- **Explicit proxy in the guest.** vm-daemon listens on `127.0.0.1:3128` and relays each connection to vsock port 4212 (`services/vm-daemon/src/relay.rs`, `transport.rs`). Desktop, `exec` and program units get `HTTP_PROXY` and `HTTPS_PROXY` (and the lowercase forms, `NO_PROXY=127.0.0.1,localhost`, `NODE_USE_ENV_PROXY=1`) pointing at it (`services/vm-daemon/src/desktop/exec.rs`), apt in the install unit uses it (`services/vm-daemon/src/install.rs`), and Chromium starts with `--proxy-server=http://127.0.0.1:3128` (`agent-vm/open-browser`).
- **Transparent egress.** With `VM_DAEMON_TRANSPARENT=1` (set in the image by `deploy/agent-vm/firecracker/rootfs/etc/systemd/system/vm-daemon.service.d/transport.conf`) on the vsock transport, vm-daemon serves a fake DNS on `127.0.0.1:53` that answers each name with an address from `198.18.0.0/15`, and iptables redirects TCP to that pool to `127.0.0.1:3129` (`services/vm-daemon/src/fakedns.rs`, `netsetup.rs`, `transparent_start.rs`). Each redirected connection reaches the proxy as `CONNECT <name>:<port>`, with the name the fake DNS handed out; a connection to an address with no live name is closed (`services/vm-daemon/src/transparent.rs`). Non-loopback IPv6 is rejected where the guest kernel supports it. A failed start leaves transparent egress off and the explicit proxy in place.
- **Who is asking.** The host relay connects to the proxy over mTLS as `/computer-runtime` and writes `MAGNET-VM 2 <vm_id> <user_id>` before any guest byte (`MAGNET-VM 1 <vm_id>` when the owner is unknown; `services/computer-runtime/src/driver/firecracker/relay.rs`, `relay_tls.rs`). vm-daemon then writes `MAGNET-AGENT <agent_id>` for an agent user's uid, or `MAGNET-AGENT system` for root and `_apt`, taking the uid from the connecting socket's row in `/proc/net/tcp`; any other connection is closed (`services/vm-daemon/src/peer_uid.rs`). The proxy's VM listener requires a client certificate and admits only the `/computer-runtime` workload (`services/egress-proxy/src/proxy/vm_tls.rs`, `services/egress-proxy/src/vm/preamble.rs`).
- **Destination gate.** `EGRESS_VM_GATE_MODE` is `off` (the binary's default), `shadow` or `enforce`; `off` refuses to start under `NODE_ENV=production` unless `EGRESS_VM_GATE_ALLOW_OFF=1` (`services/egress-proxy/src/vm/mod.rs`). Compose and Helm set `enforce` (`vmGateMode` in `deploy/services.yaml`). In `enforce`, an agent's connection to a host is admitted only when Policy Guard's `CheckEgress` allows it. On `approval_required` the proxy calls `RaiseEgressApproval` and refuses the connection, and a live tunnel is cut when a recheck finds its grant ended (`services/egress-proxy/src/vm/gate.rs`, `proto/guard/v1/policy_guard.proto`). A connection never waits on a human: a Guard failure or timeout refuses. System traffic reaches only `EGRESS_VM_SYSTEM_ALLOWLIST` (`deb.debian.org` in Compose). In `shadow` the proxy asks the Guard and logs the answer, refusing nothing (`services/egress-proxy/src/vm/shadow.rs`).
- **Static rules.** `EGRESS_VM_DENYLIST` always refuses, and a non-empty `EGRESS_VM_ALLOWLIST` must match (`services/egress-proxy/src/vm/policy.rs`). Private, loopback, link-local (`169.254.0.0/16`, the metadata range) and other non-public addresses are refused unless the `host:port` is in `EGRESS_VM_PRIVATE_HOST_ALLOWLIST` (`services/egress-proxy/src/addr.rs`, `services/egress-proxy/src/vm/target.rs`). CONNECT reaches port 443 only; with `EGRESS_VM_ALLOW_NON_WEB_PORTS` (set in Compose) any port may be tunnelled, but a port other than 80 or 443 only for an agent under `enforce` (`services/egress-proxy/src/vm/ports.rs`). Plain requests are GET or HEAD only, with no credentials (`services/egress-proxy/src/proxy/vm_serve.rs`). Each VM gets 64 concurrent connections (256 with non-web ports on) and 20 GiB in a rolling 24 h window by default, counted in memory per proxy process (`services/egress-proxy/src/vm/quota.rs`).
- **TLS interception and credentials.** With a VM CA (`EGRESS_VM_CA_CERT`, `EGRESS_VM_CA_KEY`) and Vault configured, a CONNECT to a host for which the user has a secret is intercepted: the proxy terminates TLS with a leaf the VM CA signs and forwards each request only to the CONNECT host, with the user's credential (`services/egress-proxy/src/proxy/vm_intercept.rs`, `services/egress-proxy/src/vm/ca.rs`). Every other CONNECT is an opaque tunnel. computer-runtime stages the same CA certificate (`COMPUTER_VM_CA_CERT`) on the config drive, and vm-daemon installs it in the system trust store and in each agent's NSS database and Chromium policy (`services/vm-daemon/src/trust.rs`, `browser_trust.rs`).
- **Unit settings.** On the vsock transport, desktop, `exec` and program units get `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`, `IPAddressDeny=any` and `IPAddressAllow=127.0.0.0/8 ::1/128 198.18.0.0/15` (`services/vm-daemon/src/desktop/exec.rs`, `netsetup.rs`). They also get `SocketBindDeny=any`, which the code notes has no effect: the image's systemd is built without BPF_FRAMEWORK. What keeps a unit off `127.0.0.1:3128` is the daemon's port floor (§5) and the daemon holding the port. On the tcp transport (the container image), the units keep `RestrictAddressFamilies=AF_UNIX`.
- **Inbound.** Only computer-runtime reaches the guest: it dials vm-daemon's gRPC on vsock port 4231 over mTLS, and vm-daemon admits only the `/computer-runtime` workload (`services/vm-daemon/src/api.rs`).
- **Helm** writes `VM_DRIVER` from `computer.vmDriver` (default `fake`) and sets no `FIRECRACKER_*` or `EGRESS_VM_PROXY_PORT` (`deploy/helm`), so it runs the fake driver and the proxy opens no VM listener. A production render refuses computer tools over the fake driver and a `VM_DAEMON_URL_TEMPLATE` (a vm-daemon on the tcp transport) unless `computer.allowNonVmTransport=true` (#860, `deploy/helm/magnet/templates/validate-computer-driver.yaml`).

## 11. Cost and idle shutdown

- The idle path is pause (10 min) → hibernate (2 h) → archive (30 days). All of these are per-user settings with platform caps.
- Each user has a cap on concurrently active desktops (default 4). Further agents queue their computer actions with `RESOURCE_EXHAUSTED computer_busy`, which the runtime retries with backoff.
- Spend is metered by VM-seconds running and GB-months stored. Both are recorded as `computer.usage` events per hour and shown in the existing per-agent dashboard; a desktop's share is its active seconds.
- An isolated VM counts against the same caps.

## 12. API and proto surface

**Proto: `proto/computer/v1/computer.proto`**, package `computer.v1`, service `Computer` (18 RPCs), hosted by `services/computer-runtime`. Lifecycle RPCs take `(user_id, agent_id)` only; the `kind` field is reserved, and placement is resolved in computer-runtime from `computer.agent_settings`.

```
// Lifecycle and settings. Caller: platform-api. agent-runtime is also on the SPIFFE allow-list but has no Computer client.
rpc EnsureRunning(EnsureRunningRequest) returns (EnsureRunningResponse);
rpc GetComputerSettings(GetComputerSettingsRequest) returns (ComputerSettings);
rpc UpdateComputerSettings(UpdateComputerSettingsRequest) returns (ComputerSettings);   // expected_version
rpc GetStatus(GetStatusRequest) returns (GetStatusResponse);   // vm state, eta, shared_enabled, lock, lock_version
rpc Sleep(SleepRequest) returns (SleepResponse);
rpc Reset(ResetRequest) returns (ResetResponse);
// Stream and control. Callers: platform-api (gateway, control routes); same allow-list.
rpc OpenStream(stream OpenStreamRequest) returns (stream OpenStreamResponse);   // bidi RFB bytes
rpc GetControl(GetControlRequest) returns (ControlResponse);
rpc AcquireControl(AcquireControlRequest) returns (ControlResponse);   // expected_version
rpc ReleaseControl(ReleaseControlRequest) returns (ControlResponse);
rpc RequestControl(RequestControlRequest) returns (ControlResponse);   // no caller yet
// Actions. Caller: agent-worker only.
rpc ExecuteComputerAction(ExecuteComputerActionRequest) returns (ExecuteComputerActionResponse);
rpc ExecuteFileAction(ExecuteFileActionRequest) returns (ExecuteFileActionResponse);
// Shared folder. Callers: the VM itself (/vm/<vm_id>), on behalf of an agent.
rpc PutSharedFile(PutSharedFileRequest) returns (PutSharedFileResponse);   // presigned PUT URL, object_key, expires_at
rpc CommitSharedFile(CommitSharedFileRequest) returns (SharedFileResponse);
rpc MoveSharedFile(MoveSharedFileRequest) returns (SharedFileResponse);
rpc DeleteSharedFile(DeleteSharedFileRequest) returns (DeleteSharedFileResponse);
rpc ListSharedChanges(ListSharedChangesRequest) returns (ListSharedChangesResponse);
```

`OpenStream` is a bidirectional stream: the first client message names the desktop and carries no data, every later one carries RFB bytes. The caller filters client input; the RPC does not.

**REST (platform-api)**, with zod schemas in `packages/api-contract/src/computer.ts` and `packages/api-contract/src/shared-files.ts`:

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/{id}/computer` | status: `asleep \| waking \| agent \| user \| offline`, `eta_seconds`, lock `version` |
| POST | `/v1/agents/{id}/computer/view-ticket` | `{ticket, expires_in}` |
| GET (WS) | `/v1/computer/stream?ticket=` | noVNC RFB stream |
| POST | `/v1/agents/{id}/computer/control` | `{action, lock_version, viewer_id?}` → lock, or 409 |
| GET / PUT | `/v1/agents/{id}/computer/settings` | `{isolated, shared_enabled, expected_version}` (#180) |
| GET | `/v1/shared-files?prefix=&pageToken=` | list, with `last_actor` |
| PUT | `/v1/shared-files/{path}` | upload (raw body, `If-Match` version optional) |
| GET | `/v1/shared-files/{path}` | download |
| DELETE | `/v1/shared-files/{path}` | delete |
| POST | `/v1/shared-files:move` | `{from, to}` |

**Stream events** on `/v1/stream`: `computer.state_changed`, `computer.control_changed`, `shared_file.*`.

## 13. Data model (migrations, as merged)

- `0026_shared_files.sql`, `0027_platform_api_files_grant.sql`: `computer.shared_file` and the `shared_file.*` event policies (user uploads are trust `user`; agent writes through `computer_service` are trust `untrusted`, source `agent:<id>`).
- `0028_computer_vm.sql`: `computer.vm` (one `shared` VM per user, one `isolated` VM per agent) and `computer.desktop`.
- `0034_control_lock.sql`: `computer.control_lock`.
- `0037_computer_agent_settings.sql`: `computer.agent_settings` (`isolated`, `shared_enabled`).
- `0041_computer_live_view.sql`: `computer.view_ticket_redemption` and `computer.view_session`.

All of these tables have RLS on `app.user_id`.

## 14. Rollout and task split

- **Done:** #125, #126, #127, #128, #129, #130, #180, #181, #182 (VM driver spike), #183, #184 (real VM driver, Firecracker on KVM hosts), #185 (per-agent egress and network deny), #186 (overview update), #194 (take-over follow-ups), #195 (UI: #96, #172), QA #190 and #191.

## 15. Open questions

1. **Where VMs run (resolved):** Firecracker on KVM hosts is the real driver (#184, built). E2B or Modal may be added later as an optional managed adapter.
2. **Shared logins** (Design's note on Grok): v1 keeps profiles per agent. If we add a shared profile, the panel must list which agents can use it.
3. **WebRTC timing:** move when we see takeover latency complaints, or when mobile apps need it.
4. **Quotas:** 5 GB for `/shared` and 4 concurrent desktops are starting numbers, and PM should confirm them.
5. **Sync conflicts:** last writer wins plus a conflict copy is simple. If agents edit the same file often, we may need advisory locks.
