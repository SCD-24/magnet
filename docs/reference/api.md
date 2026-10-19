<!-- generated:start cap:api-intro -->
# API Reference

Endpoints **declared on the architecture canvas** (`endpoints` widgets) - not extracted from source. Reconciliation against live routes is tooling-owned and will operate inside these same generated blocks.
<!-- generated:end cap:api-intro -->

<!-- generated:start comp:channel-gateway -->
## Channel Gateway (`channel-gateway`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/channels/:channel/webhook` | Signed inbound webhooks for Slack (events + interactivity), Teams (Bot Framework), email (Mailgun) and SMS (Twilio). Untrusted: verified, normalised and capped. Only linked senders are forwarded; `link` issues a link code; approval replies go to Policy Guard |
| **POST** | `/internal/notify` | mTLS, agent-runtime only: deliver a reply, approval prompt or digest to a destination the user owns |
<!-- generated:end comp:channel-gateway -->

<!-- generated:start comp:event-ingestion -->
## Event Ingestion API (`event-ingestion`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/api/events` | Submit a user message or system event |
| **POST** | `/api/webhooks/:source` | Inbound webhook; per-source signature verification (HMAC/JWS) required, unsigned or invalid requests rejected; payload is untrusted content, never an instruction |
| **POST** | `/v1/messages` | Chat messages posted by the Web App (apps/web-app/src/api.ts postMessage) |
| **POST** | `/v1/channel-messages` | mTLS, channel-gateway only: verified channel message → message.received (source=<channel>, trust=user, payload.channel) |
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
| **GET** | `/v1/computer/stream` | WebSocket live view of an agent's computer (noVNC/RFB relay), authorised by a single-use view ticket; the web app's Computer tab watches through it view-only |
| **GET** | `/v1/me` | Signed-in user's profile and default agent (used by the web app's getMe). On a new user's first call it also creates their Assistant (first-agent bootstrap) and reports `agentBootstrap` (`created`/`done`/`unavailable`/`failed`). |
| **POST** | `/v1/agents:bootstrap` | Retry of the first-agent bootstrap behind the web app's welcome screen → `{status, agentId}`; no-op once the user has an agent. 503 `agent_admin_unavailable`, 502 `bootstrap_failed`. |
| **GET** | `/v1/threads/:id/events` | Paginated thread events; the web app pages through it to catch up on events missed during a reconnect. |
| **GET** | `/v1/agents` | Paginated list of the caller's agents; archived agents are left out unless `include_archived=true` (400 `invalid_query` for any other value) |
| **GET** | `/v1/agents/:id/threads` | The caller's 1:1 threads with an agent, newest activity first (rooms excluded); the web app reopens the latest on load so a refresh keeps the chat |
| **GET** | `/v1/threads/{threadId}/events` | Paginated thread events from the Event Log |
| **GET** | `/v1/stream` | WebSocket: auth frame (optional `after` event id to resume) then user-scoped live events; replays up to 500 missed events, sends `resync` when the gap cannot be replayed, closes 4408 for a slow consumer |
| **GET** | `/v1/approvals` | List the caller's approvals, paged (filters: threadId, status, after, limit); RLS-scoped to the user |
| **GET** | `/v1/channel-identities` | List the user's linked channel identities |
| **POST** | `/v1/channel-links/preview` | Preview the identity behind a link code |
| **POST** | `/v1/channel-links/confirm` | Confirm a link code (step-up required) |
| **DELETE** | `/v1/channel-identities/:id` | Unlink a channel identity |
| **POST** | `/v1/channel-identities/:id/default` | Set the default notification destination |
| **GET** | `/v1/agents/:id/notification-prefs` | Get an agent's quiet hours and batch window |
| **PUT** | `/v1/agents/:id/notification-prefs` | Set an agent's quiet hours and batch window |
| **GET** | `/v1/models` | List the model catalogue (listModels) |
| **GET** | `/v1/agents/:id` | Read a single agent owned by the caller (Agents.getAgent); an archived agent is still returned, with `status: "archived"` |
| **DELETE** | `/v1/agents/:id?expected_version=N` | Archive (soft-delete) an agent so it stops receiving messages, routines and mentions; definitions, history and the handle claim are kept. 204 (also when already archived), 400 `invalid_id`/`invalid_query`, 404 `not_found` (unknown or another user's agent), 409 `version_conflict` (carries the current agent) or `default_agent` (the default agent cannot be archived), 503 `agent_admin_unavailable` |
| **POST** | `/v1/agents/:id:unarchive?expected_version=N` | Restore an archived agent (#344) so it receives messages, routines and mentions again. 200 with the agent as GET returns it (also when it is not archived, so a retry is safe), 400 `invalid_id`/`invalid_query`, 404 `not_found` (unknown or another user's agent), 409 `version_conflict` (carries the current agent), 502 `agent_read_failed` (restored, but the read-back failed), 503 `agent_admin_unavailable`/`registry_unavailable` |
| **DELETE** | `/v1/agents/:id/permanent` | Permanently delete an ARCHIVED agent (#297): its memories, routines, room memberships/leads, registry row, definitions, handle claim and deployments are removed and an `agent.deleted` event is appended (agent-runtime cancels its running tasks). Messages and events it authored stay, attributed to a deleted agent. 204, 400 `invalid_id`, 404 `not_found` (unknown, another user's, or already deleted), 409 `not_archived`, 503 `agent_admin_unavailable`/`registry_unavailable`; a part-way failure is safe to retry |
| **DELETE** | `/v1/rooms/:id` | Permanently delete an ARCHIVED room with its members, agent messages and history turns; a `room.deleted` event is appended. 204, 400 `invalid_id`, 404 `not_found` (unknown, another user's, or already deleted), 409 `not_archived` |
| **GET** | `/v1/model-providers` | Caller's provider connections |
| **PUT** | `/v1/model-providers/:provider/api-key` | Connect via API key |
| **POST** | `/v1/model-providers/:provider/subscription/start` | Begin subscription sign-in |
| **POST** | `/v1/model-providers/:provider/subscription/complete` | Finish subscription sign-in with pasted code |
| **DELETE** | `/v1/model-providers/:provider` | Disconnect provider |
| **PUT** | `/v1/model-providers/:provider/api-key` | Set the user's own API key for a model provider |
| **DELETE** | `/v1/model-providers/:provider` | Disconnect the user's model provider (called by the Web App's disconnectProvider) |
| **GET** | `/v1/model-providers` | List model providers available to the user (used by the Web App's modelProvidersApi.listModelProviders). |
| **POST** | `/v1/model-providers/:provider/subscription/start` | Begin a vendor subscription sign-in for a model provider (called by Web App startProviderSubscription) |
| **POST** | `/v1/model-providers/:provider/subscription/complete` | Complete a model-provider subscription link by submitting the code the user pasted from the provider |
| **PUT** | `/v1/agents/:id/model` | Pin or unpin an agent's model (AgentAdmin.setAgentModel) with optimistic concurrency. Body {provider, model, expected_version}; both empty = unpin. 200 agent; 409 version_conflict carries current agent; 422 eval_required/eval_failed (rolled back, no agent); 400 model_not_available when a healthy catalogue lacks the model, 503 unavailable when the catalogue could not be read (degraded, model not listed; retry). Shapes owned by @magnet/api-contract model-selection schemas. |
| **GET** | `/v1/shared-files` | List the user's shared files (paginated via opaque page token) |
| **GET** | `/v1/shared-files/{path}` | Download a shared file (attachment disposition) |
| **PUT** | `/v1/shared-files/{path}` | Upload/overwrite a shared file (max 100 MiB; optional If-Match version; 412 version_mismatch, 413 too_large) |
| **DELETE** | `/v1/shared-files/{path}` | Delete a shared file |
| **POST** | `/v1/shared-files:move` | Move/rename a shared file (409 exists if destination present) |
| **GET** | `/v1/agents/:id/routines` | List an agent's routines, newest first ({routines, nextPageToken}); each carries next_fire_at. 404 for another user's agent. |
| **POST** | `/v1/agents/:id/routines` | Create a routine (CreateRoutine) → 201 Routine; 400 with field names; 409 routine_limit over 20 per agent. |
| **PATCH** | `/v1/routines/:rid` | Update a routine (UpdateRoutine + expected_version) → 200 Routine; 409 on a stale version; 404 for another user's routine. |
| **DELETE** | `/v1/routines/:rid` | Delete a routine → 204; 404 for another user's routine. |
| **GET** | `/v1/agents/:id/budget` | Read an agent's daily/monthly spend limits (USD micros, null = unlimited), timezone, version and what it has spent today / this month (spent_*_usd_micros, with estimated_*_usd_micros the part that came from estimated call costs; cost_complete false when any call was unpriced or estimated). 404 for another user's agent. |
| **PUT** | `/v1/agents/:id/budget` | Set an agent's daily/monthly spend limits and timezone with optimistic concurrency. Body {daily_usd_micros, monthly_usd_micros, timezone, expected_version} → 200 budget; 400 invalid values or timezone; 409 version_conflict carries the current budget; 404 for another user's agent. |
| **GET** | `/v1/agents/:id/memories` | List an agent's private memories, trusted and untrusted, newest updated_at first ({items, nextPageToken}; query limit ≤ 100, pageToken). Each item has id, kind, content, trust, source, version, created_at, updated_at. 404 for another user's agent; 503 memory_unavailable when MEMORY_ENGINE_URL is unset or memory-engine is unreachable. |
| **POST** | `/v1/agents/:id/memories` | Add a user-written memory (trust trusted, source user). Body {kind, content ≤ 2000 chars} → 201 memory; 400 invalid_body; 409 memory_limit_reached over 200 per agent; 404 for another user's agent; 503 memory_unavailable. |
| **PATCH** | `/v1/agents/:id/memories/:memoryId` | Edit kind and/or content. Body {expected_version, kind?, content?} → 200 memory; 400 invalid_body; 409 version_conflict carries the current memory; 404 for another user's agent or a memory that is not this agent's; 503 memory_unavailable. |
| **DELETE** | `/v1/agents/:id/memories/:memoryId` | Delete a memory → 204; 404 for another user's agent or a memory that is not this agent's; 503 memory_unavailable. |
| **GET** | `/v1/agents/:id/tools` | Read an agent's tool allowlist at its active definition ({version, tools:[{tool_id, version, actions, name, description, available?}]}); a missing or revoked tool is listed with available false and empty name and description. 404 for another user's agent; 503 tool_admin_unavailable when TOOL_REGISTRY_URL is unset. |
| **PUT** | `/v1/agents/:id/tools` | Replace the allowlist (max 20 tools, 20 actions each; empty removes all). Body {tools:[{tool_id, version, actions}], expected_version, acknowledge?} → 200 {agent, changed, version}, saved as a new definition version. 400 invalid_body (incl. duplicate tool_id); 422 unknown_tool (also another user's private tool), tool_not_approved (status not approved or lint not passed), unknown_action (not a key of the tool's risk_classes), eval_required (a tool change is risky: resend with acknowledge true) or eval_failed; 409 version_conflict carries the current agent; 404 for another user's agent; 503 tool_admin_unavailable. |
<!-- generated:end comp:platform-api -->
