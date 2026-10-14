<!-- generated:start cap:api-intro -->
# API Reference

Endpoints **declared on the architecture canvas** (`endpoints` widgets) - not extracted from source. Reconciliation against live routes is tooling-owned and will operate inside these same generated blocks.
<!-- generated:end cap:api-intro -->

<!-- generated:start comp:channel-gateway -->
## Channel Gateway (`channel-gateway`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/channels/:channel/webhook` | Inbound messages from Slack, Teams, email and SMS; normalised and @handle mentions parsed |
| **POST** | `/internal/notify` | Deliver reply/notification/approval prompt to a channel |
<!-- generated:end comp:channel-gateway -->

<!-- generated:start comp:event-ingestion -->
## Event Ingestion API (`event-ingestion`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/api/events` | Submit a user message or system event |
| **POST** | `/api/webhooks/:source` | Inbound webhook; per-source signature verification (HMAC/JWS) required, unsigned or invalid requests rejected; payload is untrusted content, never an instruction |
| **POST** | `/v1/messages` | Chat messages posted by the Web App (apps/web-app/src/api.ts postMessage) |
<!-- generated:end comp:event-ingestion -->

<!-- generated:start comp:platform-api -->
## Platform API (`platform-api`)

| Method | Path | Description |
|---|---|---|
| **GET** | `/api/tasks` | Team task board (paginated, user-scoped) |
| **GET** | `/api/agents` | List the user's agents |
| **POST** | `/api/agents` | Create an agent from a definition |
| **POST** | `/api/agents/:id/deploy` | Pin a definition version (risky changes are eval-gated) |
| **GET** | `/api/memory` | List memory records (paginated) |
| **PATCH** | `/api/memory/:id` | Correct a memory record (via Memory Engine) |
| **DELETE** | `/api/memory/:id` | Delete a memory record (via Memory Engine) |
| **POST** | `/api/tools` | Register an HTTP, code or prompt tool version |
| **POST** | `/api/mcp-servers` | Register a remote MCP server |
| **POST** | `/api/rules` | Create a policy rule (forwarded to Policy Guard) |
| **POST** | `/v1/approvals/:id/decision` | Approve or deny (forwarded to Policy Guard; step-up for high risk) |
| **GET** | `/api/agents/:id/vm/stream` | VM take-over view (WebRTC/noVNC proxy) |
| **GET** | `/api/stream` | WebSocket/SSE stream of agent replies and task updates (user-scoped) |
| **GET** | `/v1/me` | Signed-in user's profile and default agent (used by the web app's getMe) |
| **GET** | `/v1/threads/:id/events` | Paginated thread events; the web app pages through it to catch up on events missed during a reconnect. |
| **GET** | `/v1/agents` | Paginated list of the caller's agents |
| **GET** | `/v1/threads/{threadId}/events` | Paginated thread events from the Event Log |
| **GET** | `/v1/stream` | WebSocket: auth frame then user-scoped live events |
| **GET** | `/v1/approvals` | List the caller's approvals, paged (filters: threadId, status, after, limit); RLS-scoped to the user |
<!-- generated:end comp:platform-api -->
