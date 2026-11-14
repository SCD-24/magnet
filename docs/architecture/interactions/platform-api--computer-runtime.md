<!-- generated:start edge:platform-api→computer-runtime -->
# Interaction: Platform API → Agent VMs

- **Participants:** `platform-api` → `computer-runtime`
- **Transport:** `gRPC mTLS (status, control, settings, EnsureRunning, OpenStream RFB relay; ListWakes, CancelWake for the user's pending wake_when wakes)`
<!-- generated:end edge:platform-api→computer-runtime -->

## Contract

Platform API is a gRPC client of the `Computer` service (`proto/computer/v1/computer.proto`). It uses:
- `GetStatus` and `GetControl` for `GET /v1/agents/{id}/computer`
- `EnsureRunning` when it issues a view ticket (`POST /v1/agents/{id}/computer/view-ticket`, `{ticket, expires_in: 60}`)
- `OpenStream`, a bidirectional stream that carries the agent desktop's RFB bytes, for the `wss://…/v1/computer/stream?ticket=…` gateway
- `GetControl`, `AcquireControl` and `ReleaseControl` with `expected_version` for `POST /v1/agents/{id}/computer/control` (REST body `{action, lock_version, viewer_id?}`); a stale version returns 409

Invariants:
- The browser never connects to computer-runtime or the VM.
- Viewer keyboard and pointer messages are dropped server-side unless the user holds the control lock.
- At most `COMPUTER_MAX_VIEWERS` (3) viewers per desktop.
- Placement (shared or isolated VM) is resolved by computer-runtime from `computer.agent_settings`. Requests carry only `(user_id, agent_id)`; the `kind` field is reserved, so the caller can't choose it.
- `/shared` REST (`/v1/shared-files`) does not use this edge. Platform API writes the store directly through `packages/db/src/shared-files-core.ts`.

## Auth

- **Service to service:** mTLS with SPIFFE ids (`spiffe://magnet.local/platform-api`). computer-runtime admits only `/platform-api` and `/agent-runtime` on these RPCs (`ALLOWED_CALLERS` in `services/computer-runtime/src/config.rs`, checked in `api.rs`). `COMPUTER_URL` must be `https://` with `GUARD_TLS_CERT`, `GUARD_TLS_KEY` and `GUARD_TLS_CA`; a client without mTLS (h2c for `http://`, or server TLS with no client certificate for `https://` without those files) is allowed only with `MAGNET_INSECURE_DEV_AUTH=1`.
- **User:** the normal bearer token on the REST routes. Agent ownership is checked by `checkOwnership` in `computer.ts`, which asks the registry `Agents.GetAgent` as the caller.
- **View ticket:** single use, HMAC-signed with `COMPUTER_TICKET_SECRET`, and bound to the user, agent, VM and a nonce. Its TTL is 60 s. The WebSocket upgrade must carry the same user's bearer (`Authorization` header or a `bearer.<token>` subprotocol). Redemption and open viewers are stored in Postgres (`computer.view_ticket_redemption`, `computer.view_session`; `0041_computer_live_view.sql`), so replay protection holds across replicas.

## Flow

1. The web app calls `POST /v1/agents/{id}/computer/view-ticket`. Platform API checks ownership (`Agents.GetAgent`), calls `EnsureRunning`, and returns a ticket.
2. The browser opens `/v1/computer/stream?ticket=…`. The gateway verifies the bearer, the ticket signature and expiry, and the viewer cap, then consumes the ticket.
3. The gateway opens `Computer.OpenStream`. computer-runtime relays it to the in-VM daemon's `Desktop.StreamDesktop` (mTLS, VM SPIFFE id), which reads the agent's `vnc.sock`.
4. Lock and input-holder changes are pushed to open streams through a Postgres LISTEN/NOTIFY feed (`computer-control-feed.ts`); with the feed wired the gateway re-checks the desktop, agent and lock only every `COMPUTER_SAFETY_POLL_INTERVAL_MS` (15 s), and without a feed every `COMPUTER_POLL_INTERVAL_MS` (3 s). Input passes only while the lock is `user` or `handoff_pending`, and, when the take over named a `viewer_id`, only from that tab's stream (#194).
5. Take over and hand back go through `POST …/computer/control`. Each change appends `computer.control_changed`.

## Code

- Platform API:
  - `services/platform-api/src/computer.ts` (status, tickets, `checkOwnership`)
  - `computer-stream.ts` and `computer-stream-session.ts` (gateway)
  - `computer-view-store.ts` (shared view state)
  - `computer-control.ts`
  - `computer-settings.ts`
  - config in `config.ts`
- computer-runtime:
  - `services/computer-runtime/src/api.rs` (gRPC server and caller checks)
  - `lifecycle.rs` (EnsureRunning, OpenStream)
  - `control.rs` (lock)
  - `desktop.rs` (daemon client)
- Design: `docs/architecture/agent-computer.md` §7–§8.
