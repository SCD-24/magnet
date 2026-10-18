# Agent computer: live view, user takeover and the shared folder

Status: accepted (decision by Glenn, Oct 16 2026). Tracks #95. Owner: Magnet Architect. Updated Oct 18 2026 to match what has merged.

## 1. Summary

Each user gets **one VM**. Inside it, every agent has its **own desktop, home folder and browser profile**, running as a separate Linux user. All agents on the VM can read and write one **shared folder, `/shared`**. The VM **sleeps when idle** and **wakes on demand** from a snapshot. A sensitive agent can be given **its own isolated VM**, which has no `/shared` unless the user turns it on.

The user watches an agent's desktop in the Computer tab through a **stream gateway in platform-api**. They can **take over** with a control lock that pauses the agent, and hand control back. The browser never connects to the VM directly. The VM holds no secrets, and all traffic out of it goes through the Egress Proxy.

**Implementation status (Oct 18):**

| Area | State | Where |
|---|---|---|
| `/shared` store, audit and REST | built (#125, #126) | `computer.shared_file` (`0026_shared_files.sql`), bucket `magnet-shared` (`packages/db/src/shared-files-core.ts`), `/v1/shared-files` |
| Shared Files UI | built (#96) | `apps/web-app/src/files/` |
| Lifecycle state machine | built (#127) behind a fake driver | `services/computer-runtime/src/lifecycle.rs`, `idle.rs`, `driver.rs`; `0028_computer_vm.sql` |
| Per-agent desktops | built (#128) | `services/vm-daemon/src/desktop.rs`, `shared.rs` |
| Live view tickets and gateway | built (#129, #195) | `services/platform-api/src/computer.ts`, `computer-stream.ts`; `0041_computer_live_view.sql` |
| Control lock | built (#130), including the Policy Guard block. Follow-ups planned in #194 | `services/computer-runtime/src/control.rs`, `services/platform-api/src/computer-control.ts`; `0034_control_lock.sql` |
| Shared VM by default, per-agent `isolated`/`shared_enabled` | built (#180). Moving placement into computer-runtime is planned in #224 | `computer.agent_settings` (`0037_computer_agent_settings.sql`), `vmKindFor` in `computer.ts` |
| Agent writes to `/shared` | built (#181) | `PutSharedFile` / `CommitSharedFile` / `MoveSharedFile` / `DeleteSharedFile` / `ListSharedChanges` in `proto/computer/v1/computer.proto` |
| In-VM `/shared` sync | built (#183) | `services/vm-daemon/src/sync.rs` |
| Computer tab UI | built (#172), view-only live view | `apps/web-app/src/` (Computer tab) |
| Real VM driver | **planned**: spike #182, then #184 | none |
| Per-agent egress and network deny | **planned** (#185) | none |
| Overview text update | done (#186) | `docs/architecture/overview.md`, `docs/domain/glossary.md`, interaction docs |

This doc replaces the "one persistent microVM per agent" line in `docs/architecture/overview.md` (Agent VMs section) and the glossary. Both generated blocks were updated by hand in #186; `docs/system-level.yml` holds no component text.

## 2. Requirements

From #95, Design's take-over comment, QA's criteria and Glenn's decision:

1. One VM per user. Separate desktop, home and browser profile per agent.
2. `/shared` is read-write for every agent desktop on the user's VM. It survives sleep, wake and snapshots.
3. Every write, rename and delete in `/shared` is recorded in the event log. Agent changes are recorded as `untrusted` with source `agent:<id>`, and user changes as `user` with source `user:<id>`.
4. Users upload and download `/shared` files through platform-api, never by reaching the VM.
5. Agents can't read each other's homes or browser profiles. No secrets go in the VM or in `/shared`.
6. All egress goes through one controlled exit point (the Egress Proxy).
7. No user can ever reach another user's VM, desktop, stream or `/shared`.
8. Live view: only the owning user can watch, and only the selected agent's desktop is shown.
9. Control lock: one driver at a time. The agent issues no input while the user drives, and every handoff is logged.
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
- **paused:** a memory snapshot is held and nothing executes. Resuming takes about 1–3 s.
- **hibernated:** memory and disk are written to object storage and the VM is fully stopped. Restoring takes about 5–20 s.
- **archived:** only the disk snapshot is kept. The next wake is a cold boot.
- **failed:** a terminal error. The user sees "offline" and can reset.

**What wakes a VM:**
- A task that needs a computer tool. The agent-runtime activity calls `EnsureRunning` before forwarding the action.
- A user opening the live view.
- A user taking over.

Uploading to `/shared` does **not** wake the VM, because files are stored platform-side (§6).

**Idle** means no input from an agent or the user, no open stream and no active lease for N minutes. The default is 10 minutes. Idle detection lives in computer-runtime, not in the VM.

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

## 6. `/shared`: layout, permissions and audit

**Source of truth is platform-side, not the VM disk.** The files live in object storage (MinIO in dev; `docker-compose.yml` service `minio`) under `shared/<user_id>/<path>`, and there is one index row per file in `computer.shared_file`. That means:
- uploads and downloads work while the VM is asleep, or before any VM exists, so Design's #96 can ship first;
- files survive sleep, hibernation, reset and archive by construction;
- every change goes through one writer that can append the audit event in the same transaction.

**In the VM**, vm-daemon keeps `/shared` in sync with the store (`services/vm-daemon/src/sync.rs`, #183):
- It pulls `ListSharedChanges` after a persisted cursor (`/var/lib/magnet/shared.cursor`) on start, on wake, and every 30 s, and writes changes to disk as root with group-writable permissions.
- It watches with fanotify (falling back to inotify), and pushes each closed write, rename or delete to computer-runtime as `PutSharedFile` + `CommitSharedFile`, `MoveSharedFile` or `DeleteSharedFile` (#181). The push is attributed to the agent user that made the change, using the writing process's uid. The daemon's own pull writes are not echoed back as uploads.
- Content moves through task-scoped presigned URLs via the Egress Proxy (as the overview already requires). There is no direct storage access from the VM.
- Conflicts resolve as last writer wins on `version`. The losing copy is kept as `name (conflict <agent>).ext`.

**Layout:** a flat user namespace. The UI shows folders; paths are normalised and must not contain `..`, a leading `/` or control characters. Limits: 1,024 bytes per path, 100 MB per file, and a 5 GB quota per user (configurable). There is no per-agent subfolder by default, but agents may create one.

**Permissions:**
- On the platform side, RLS on `app.user_id` covers both the index row and the event.
- In the VM, the `shared` group described in §5.
- An isolated VM does not mount `/shared` unless the agent's `shared_enabled` is true. Only the user can set it, through `PUT /v1/agents/{id}/computer/settings` (`computer.agent_settings`, #180).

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
2. platform-api checks that the agent belongs to the caller (RLS) and asks computer-runtime to `EnsureRunning`. It then returns `{ticket, expires_in: 60}`. The ticket is single use, HMAC-signed, and bound to the user, agent, VM and a random nonce.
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

- **REST:** `POST /v1/agents/{id}/computer/control` with `{action, expected_version}` (`services/platform-api/src/computer-control.ts`). Every change bumps `version`, and a stale version returns 409.
- **The agent pauses while the user holds the lock.** The task workflow waits for the `computer.control_released` signal (`services/agent-runtime/src/workflows/control-wait.ts`, `control-subscriber.ts`). Policy Guard also blocks computer tools with `control_held_by_user` while the lock is `user` or `handoff_pending` (§9). vm-daemon refuses `AgentInput` once computer-runtime pushes the lock with `SetControl`; wiring agent input end to end is part of #194.
- **Audit:** every transition appends one `computer.control_changed` event.
- **Gaps, planned in #194:**
  - the stream gateway re-reads the lock on a 3 s poll instead of being pushed changes
  - a race between two tabs of the same user
  - vm-daemon refusing agent input as a second check

## 9. Policy Guard and audit integration

- Computer tool actions (browser, shell, file): agent-runtime asks Policy Guard to decide (allow, deny or approval). Only after an allow does agent-runtime ask computer-runtime to execute, and computer-runtime is the only caller of vm-daemon. **Policy Guard never calls the VM**, the same way the runtime performs storage writes elsewhere only after guard approval. **Built:** for `computer@…` tools, Decide reads `computer.control_lock` (`services/policy-guard/src/store/control.rs`) and blocks at the hard stage with `control_held_by_user` while the user drives, without asking the user (`src/eval/hard.rs`). **Not built yet:** the execute-after-allow call from agent-runtime to computer-runtime (the `Computer` proto has no action rpc today).
- User actions in the live view are **not** proposed to the guard. They are the user acting directly. We record the takeover and hand-back, but not keystrokes.
- An isolated VM's `shared_enabled` toggle is a user-only setting, written through platform-api and recorded as `computer.settings_changed`.
- SPIFFE ids: `spiffe://magnet/computer-runtime` for the orchestrator, and `spiffe://magnet/vm/<vm_id>` for each VM's daemon, issued at boot by a SPIRE node attestor tied to the VM id. Only computer-runtime may call vm-daemon (`COMPUTER_RUNTIME_WORKLOAD` in `services/vm-daemon/src/api.rs`).

## 10. Egress

- VMs run on an isolated network with default-deny. The only route out is the Egress Proxy (`services/egress-proxy`), as today's overview requires.
- **Ruling from #191, planned in #185:**
  - Desktop units must allow `AF_UNIX AF_INET AF_INET6`. Today they set `RestrictAddressFamilies=AF_UNIX` (`services/vm-daemon/src/desktop.rs`), which blocks Chromium entirely.
  - Restrict at the IP layer instead: `IPAddressDeny=any` plus `IPAddressAllow=<egress proxy>`, or the matching nftables rule.
  - Start Chromium with `--proxy-server` pointing at the proxy.
- Requests without an Execution Token reach only the per-agent read-only allowlist, with no credentials.
- The proxy sees the source VM's SPIFFE id, plus the agent through a per-agent proxy credential that vm-daemon injects into each desktop's `HTTPS_PROXY`. It applies that agent's allowlist, not the whole VM's.
- No inbound connections to the VM except computer-runtime → vm-daemon on mTLS.

## 11. Cost and idle shutdown

- The idle path is pause (10 min) → hibernate (2 h) → archive (30 days). All of these are per-user settings with platform caps.
- Each user has a cap on concurrently active desktops (default 4). Further agents queue their computer actions with `RESOURCE_EXHAUSTED computer_busy`, which the runtime retries with backoff.
- Spend is metered by VM-seconds running and GB-months stored. Both are recorded as `computer.usage` events per hour and shown in the existing per-agent dashboard; a desktop's share is its active seconds.
- An isolated VM counts against the same caps.

## 12. API and proto surface

**Proto: new package `proto/computer/v1/computer.proto`**, service `Computer`, hosted by the new `services/computer-runtime`. Callers are platform-api and agent-runtime (SPIFFE allow-list):

```
rpc EnsureRunning(EnsureRunningRequest) returns (ComputerStatus);   // user_id, agent_id → wakes if needed
rpc GetStatus(GetStatusRequest) returns (ComputerStatus);           // vm state + desktop state + lock
rpc Sleep(SleepRequest) returns (ComputerStatus);
rpc Reset(ResetRequest) returns (ComputerStatus);
rpc AcquireControl(AcquireControlRequest) returns (ControlLock);    // expected_version
rpc ReleaseControl(ReleaseControlRequest) returns (ControlLock);
rpc OpenStream(OpenStreamRequest) returns (OpenStreamResponse);     // gateway → upstream address + one-time token
rpc PutSharedFile / MoveSharedFile / DeleteSharedFile               // vm-daemon pushes (agent attribution)
```

**REST (platform-api)**, with zod schemas in `packages/api-contract/src/computer.ts` and `packages/api-contract/src/shared-files.ts`:

| Method | Path | Notes |
|---|---|---|
| GET | `/v1/agents/{id}/computer` | status: `asleep \| waking \| agent \| user \| offline`, `eta_seconds`, lock `version` |
| POST | `/v1/agents/{id}/computer/view-ticket` | `{ticket, expires_in}` |
| GET (WS) | `/v1/computer/stream?ticket=` | noVNC RFB stream |
| POST | `/v1/agents/{id}/computer/control` | `{action, expected_version}` → lock, or 409 |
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

- **Done:** #125, #126, #127, #128, #129, #130, #180, #181, #183, #195 (UI: #96, #172).
- **Planned:**
  - #182 VM driver spike
  - #184 real VM driver
  - #185 per-agent egress and IP-layer deny
  - #194 take-over follow-ups
  - #186 overview update
  - QA: #190, #191

## 15. Open questions

1. **Where VMs run:** Firecracker, Cloud Hypervisor, libvirt, Kata or a managed adapter. This is being decided by spike #182.
2. **Shared logins** (Design's note on Grok): v1 keeps profiles per agent. If we add a shared profile, the panel must list which agents can use it.
3. **WebRTC timing:** move when we see takeover latency complaints, or when mobile apps need it.
4. **Quotas:** 5 GB for `/shared` and 4 concurrent desktops are starting numbers, and PM should confirm them.
5. **Sync conflicts:** last writer wins plus a conflict copy is simple. If agents edit the same file often, we may need advisory locks.
