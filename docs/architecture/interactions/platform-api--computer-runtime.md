<!-- generated:start edge:platform-api→computer-runtime -->
# Interaction: Platform API → Agent VMs

- **Participants:** `platform-api` → `computer-runtime`
- **Transport:** `WebRTC / noVNC (take-over view, user-authorized)`
<!-- generated:end edge:platform-api→computer-runtime -->

## Contract

Platform API is a gRPC client of the `Computer` service (`proto/computer/v1/computer.proto`). It uses:
- `GetStatus` and `GetControl` for `GET /v1/agents/{id}/computer`
- `EnsureRunning` when it issues a view ticket (`POST /v1/agents/{id}/computer/view-ticket`, `{ticket, expires_in: 60}`)
- `OpenStream`, a bidirectional stream that carries the agent desktop's RFB bytes, for the `wss://…/v1/computer/stream?ticket=…` gateway
- `GetControl`, `AcquireControl` and `ReleaseControl` with `expected_version` for `POST /v1/agents/{id}/computer/control`; a stale version returns 409

Invariants:
- The browser never connects to computer-runtime or the VM.
- Viewer keyboard and pointer messages are dropped server-side unless the user holds the control lock.
- At most `COMPUTER_MAX_VIEWERS` (3) viewers per desktop.
- Placement (shared or isolated VM): today platform-api passes a VM kind it computes with `vmKindFor` from `computer.agent_settings`. Moving that resolution into computer-runtime, so the caller can't choose it, is planned in #224.
- `/shared` REST (`/v1/shared-files`) does not use this edge. Platform API writes the store directly through `packages/db/src/shared-files-core.ts`.

## Auth

- **Service to service:** mTLS with SPIFFE ids. computer-runtime admits only `/platform-api` and `/agent-runtime` (`ALLOWED_CALLERS` in `services/computer-runtime/src/config.rs`, checked in `api.rs`). Platform API uses mTLS when `COMPUTER_URL` is `https://`.
- **User:** the normal bearer token on the REST routes. Agent ownership is checked against the registry and RLS on `app.user_id`.
- **View ticket:** single use, HMAC-signed with `COMPUTER_TICKET_SECRET`, and bound to the user, agent, VM and a nonce. Its TTL is 60 s. The WebSocket upgrade must carry the same user's bearer (`Authorization` header or a `bearer.<token>` subprotocol). Redemption and open viewers are stored in Postgres (`computer.view_ticket_redemption`, `computer.view_session`; `0041_computer_live_view.sql`), so replay protection holds across replicas.

## Flow

1. The web app calls `POST /v1/agents/{id}/computer/view-ticket`. Platform API checks ownership, calls `EnsureRunning`, and returns a ticket.
2. The browser opens `/v1/computer/stream?ticket=…`. The gateway verifies the bearer, the ticket signature and expiry, and the viewer cap, then consumes the ticket.
3. The gateway opens `Computer.OpenStream`. computer-runtime relays it to the in-VM daemon's `Desktop.StreamDesktop` (mTLS, VM SPIFFE id), which reads the agent's `vnc.sock`.
4. The gateway re-reads the desktop, agent and lock every `COMPUTER_POLL_INTERVAL_MS` (3 s). Input passes only while the lock is `user` or `handoff_pending`. Pushing lock changes instead of polling is planned in #194.
5. Take over and hand back go through `POST …/computer/control`. Each change appends `computer.control_changed`.

## Code

- Platform API:
  - `services/platform-api/src/computer.ts` (status, tickets, `vmKindFor`)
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
