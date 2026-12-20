<!-- generated:start cap:api-intro -->
# API Reference

Endpoints **declared on the architecture canvas** (`endpoints` widgets) - not extracted from source. Reconciliation against live routes is tooling-owned and will operate inside these same generated blocks.
<!-- generated:end cap:api-intro -->


<!-- generated:start comp:event-ingestion -->
## Ingress Gateway (`event-ingestion`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/api/events` | Submit a user message or system event |
| **POST** | `/api/webhooks/:source` | Inbound webhook; per-source signature verification (HMAC/JWS) required, unsigned or invalid requests rejected; payload is untrusted content, never an instruction |
| **POST** | `/v1/messages` | Chat messages posted by the Web App (apps/web-app/src/api.ts postMessage) |
| **POST** | `/v1/channel-messages` | mTLS, channel-gateway only: verified channel message → message.received (source=<channel>, trust=user, payload.channel) |
| **POST** | `/channels/:channel/webhook` | Signed inbound webhooks for Slack (events + interactivity), Teams (Bot Framework), email (Mailgun) and SMS (Twilio). Untrusted: verified, normalised and capped. Only linked senders are forwarded; `link` issues a link code; approval replies go to Policy Guard |
| **POST** | `/internal/notify` | mTLS, agent-runtime only: deliver a reply, approval prompt or digest to a destination the user owns |
<!-- generated:end comp:event-ingestion -->

### Message attachments (`POST /v1/messages`)

`attachments` is optional: up to 10 pinned references `{ path, version, sha256, name, mediaType, size }`, where `path` lies under the reserved shared-file prefix `uploads/`. Bytes are never sent in the request, the event or Temporal; readers fetch them by reference. `text` may be empty when at least one attachment is present; a message with neither is refused with `400 invalid_body`. Event payloads are append-only, so attachment names stored in a `message.received` payload cannot be removed later.

### Chat attachment upload (`POST /v1/shared-files:upload`)

`POST /v1/shared-files:upload?thread=<threadId>&name=<original name>` stores one chat attachment. The body is the raw bytes (up to 25 MiB) and the request `Content-Type` is stored with the file. `thread` is 1-64 characters of letters, digits, `_` and `-`. The server stores the file create-only at `uploads/<threadId>/<ulid>-<safe name>`; `name` is reduced to a base name of letters, digits, space, `.`, `-` and `_` (at most 50 characters), so a client cannot choose or overwrite a path.

Success is `201` with the shared-file JSON (as for `PUT /v1/shared-files/{path}`) and `ETag: "<version>"`. Refusals, as `{code, message}`:

- `400 invalid_request`: `thread` or `name` is missing or malformed.
- `413 too_large`: the body exceeds 25 MiB.
- `507 quota_exceeded`: the user's storage quota is full.
- `429 rate_limited`: more than 30 uploads per user in 60 s, or more than 4 per user or 8 in total are being buffered at once.

The `uploads/` prefix is reserved: `PUT /v1/shared-files/uploads/...` and `POST /v1/shared-files:move` into `uploads/` answer `400 invalid_path`.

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
| **GET** | `/v1/channel-identities` | List the user's linked channel identities |
| **POST** | `/v1/channel-links/preview` | Preview the identity behind a link code |
| **POST** | `/v1/channel-links/confirm` | Confirm a link code (step-up required) |
| **DELETE** | `/v1/channel-identities/:id` | Unlink a channel identity |
| **POST** | `/v1/channel-identities/:id/default` | Set the default notification destination |
| **GET** | `/v1/agents/:id/notification-prefs` | Get an agent's quiet hours and batch window |
| **PUT** | `/v1/agents/:id/notification-prefs` | Set an agent's quiet hours and batch window |
| **GET** | `/v1/models` | List the model catalogue (listModels) |
| **GET** | `/v1/agents/:id` | Read a single agent owned by the caller (Agents.getAgent) |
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
| **PUT** | `/v1/agents/:id/model` | Pin or unpin an agent's model (AgentAdmin.setAgentModel) with optimistic concurrency. Body {provider, model, expected_version}; both empty = unpin. 200 agent; 409 version_conflict carries current agent; 422 eval_required/eval_failed (rolled back, no agent). Shapes owned by @magnet/api-contract model-selection schemas. |
| **GET** | `/v1/shared-files` | List the user's shared files (paginated via opaque page token) |
| **GET** | `/v1/shared-files/{path}` | Download a shared file (attachment disposition) |
| **PUT** | `/v1/shared-files/{path}` | Upload/overwrite a shared file (max 100 MiB; optional If-Match version; 412 version_mismatch, 413 too_large) |
| **DELETE** | `/v1/shared-files/{path}` | Delete a shared file |
| **POST** | `/v1/shared-files:move` | Move/rename a shared file (409 exists if destination present) |
| **POST** | `/v1/shared-files:batchDelete` | Delete 1-500 shared files in one request. Body `{items: [{path, version?}]}`, strict; `version` (1-999999999) must still be current when given. 200 `{results}`, one per item in request order: `{path, status, error?}` with status `deleted`, `not_found` (missing or another user's), `stale` (version moved on) or `error`; `error` is `invalid_path` or `internal_error` and is set only with status `error`. Items run one after another, each as the single delete does; one failure does not stop the rest. 400 `invalid_request` for a bad body; 413 `payload_too_large` above 3,136,000 bytes. |
| **GET** | `/v1/agents/:id/routines` | List an agent's routines, newest first ({routines, nextPageToken}); each carries next_fire_at. 404 for another user's agent. |
| **POST** | `/v1/agents/:id/routines` | Create a routine (CreateRoutine) → 201 Routine; 400 with field names; 409 routine_limit over 20 per agent. |
| **PATCH** | `/v1/routines/:rid` | Update a routine (UpdateRoutine + expected_version) → 200 Routine (with `spec_hash`); 409 on a stale version; 404 for another user's routine. |
| **DELETE** | `/v1/routines/:rid` | Delete a routine → 204; 404 for another user's routine. |
| **GET** | `/v1/routines/:rid/grant` | The routine's active grant (RoutineGrant) plus `state` (`active`, `expired` or `spec_changed`; `spec_changed` wins when both apply) and `now`, the server clock; 404 `no_grant` when none (#860). `created_at`, `expires_at` and `now` are **epoch seconds** (integers), not ISO strings like a routine's `created_at`. `state` is for display only: nothing enforces a grant yet. |
| **PUT** | `/v1/routines/:rid/grant` | Issue a grant `{spec_hash, commands, hosts, limits, ttl_s}` → 201. Needs a fresh step-up (403 `step_up_required`). The server sets `created_at` and `expires_at` (epoch seconds; `ttl_s` is seconds, 1 to 2592000); `spec_hash` is the one a routine response carries; 409 `spec_changed`; 400 on any other field or a grant outside the contract, with `fields` naming the entry (`commands.1.action`) and why (e.g. root is never granted, the real desktop is never granted). Revokes the active grant. Stored only: nothing enforces it yet. |
| **DELETE** | `/v1/routines/:rid/grant` | Revoke the active grant → 204; 404 `no_grant`. |
| **POST** | `/v1/account/erasure` | File an account erasure request (#1430 E2): needs a fresh step-up (403 `step_up_required`); no body field is accepted (400). 202 `{id, grace_until}` (14 days from the database clock); 409 `erasure_pending` with `grace_until` while one is open; 429 `rate_limited` with `Retry-After` over 5 an hour; 503 `erasure_unavailable`. Nothing is deleted or disabled yet. |
| **DELETE** | `/v1/account/erasure` | Cancel the pending request (fresh step-up) → 200 `{id, state}`; 404 `no_pending_request`. |
| **GET** | `/v1/account/erasure` | The latest request `{id, state, requested_at, grace_until, cancelled_at}`, or `{state: "none"}`. |
| **POST** | `/v1/rooms/{roomId}/pauses/{correlationId}/resume` |  |
| **GET** | `/v1/agents/:id/tools/:toolId/permissions` | Read a tool's per-action permission levels for an agent |
| **PUT** | `/v1/agents/:id/tools/:toolId/permissions` | Set the per-action permission (allow \| ask \| deny) for one of an agent's tools |
| **PUT** | `/v1/me/default-agent` |  |
| **DELETE** | `/v1/agents/:id/computer/own` |  |
| **GET** | `/v1/agents/:id/computer/packages` |  |
| **POST** | `/v1/agents/:id/computer/packages/offers/:offerId` |  |
| **DELETE** | `/v1/agents/:id/computer/packages/:name` |  |
| **GET** | `/v1/me/system-guidance` |  |
| **PUT** | `/v1/me/system-guidance/:key` |  |
| **DELETE** | `/v1/me/system-guidance/:key` |  |
| **GET** | `/v1/me/tools` |  |
| **PUT** | `/v1/me/tools/:id` |  |
| **DELETE** | `/v1/me/tools/:id` |  |
| **GET** | `/v1/me/agent-templates` |  |
| **POST** | `/v1/me/agent-templates` |  |
| **PUT** | `/v1/me/agent-templates/:key` |  |
| **DELETE** | `/v1/me/agent-templates/:key` |  |
| **POST** | `/v1/me/agent-templates:reset` |  |
| **GET** | `/v1/me/skills` |  |
| **POST** | `/v1/me/skills` |  |
| **POST** | `/v1/me/skills:reset` |  |
| **PUT** | `/v1/me/skills/:key` |  |
| **DELETE** | `/v1/me/skills/:key` |  |
| **GET** | `/v1/agents/:id/skills` |  |
| **PUT** | `/v1/agents/:id/skills/:key` |  |
| **GET** | `/v1/secrets` |  |
| **GET** | `/v1/secrets/where` | For each of the caller's set secrets, the computers it reaches (`shared` or `own`) and its state on each (`attached`, `withheld_shared_computer`, `needs_window`), by the egress proxy's rule (a secret ticked for agents is `needs_window` on the shared computer, root or not; an ask-each-time secret is `needs_window` on an own computer too; `withheld_shared_computer` is no longer sent, and `rootNow`/`rootBefore` only drive the warning); 502/503 when the placement or the registry cannot answer |
| **POST** | `/v1/secrets` | Create a secret; scheme `headers` takes `injections` and `values` instead of `value` |
| **PUT** | `/v1/secrets/:id/value` | Set a secret's `value`, or the `values` of a `headers` secret (one per stored header, in order) |
| **PATCH** | `/v1/secrets/:id/routing` | Change a secret's routing: body (strict, at least one of) `pathPrefixes`, `agentIds`, `unscopedDefault`, `respectExistingAuth`, `askEachTime`, `allowUnattended` (default false: lets an unattended routine use the secret without a window). Turning `askEachTime` off or `allowUnattended` on needs a fresh step-up, else 403 `step_up_required`. `allowUnattended` and `askEachTime` cannot both be on: 400 from the request check, 409 `unattended_exclusive` against the stored row. 409 `secret_revoked` for a revoked secret |
| **GET** | `/v1/secrets/:id/public-values` | The non-secret header values of the caller's set `headers` secret; empty when pending or another scheme |
| **DELETE** | `/v1/secrets/:id` |  |
| **POST** | `/v1/shared-files:upload` |  |
| **PUT** | `/v1/agents/:id/tools` |  |
| **GET** | `/v1/agents/:id/usage` |  |
| **GET** | `/v1/connections` |  |
| **PUT** | `/v1/agents/:id/delegates` |  |
| **POST** | `/v1/agents/:id:unarchive` |  |
| **POST** | `/v1/tasks/:taskId/feedback` |  |
| **GET** | `/v1/computer/stream` |  |
| **GET** | `/v1/gate/status` |  |
| **GET** | `/v1/me/review/summary` |  |
| **DELETE** | `/v1/secrets/:id/record` |  |
| **GET** | `/v1/me/skills/:key/versions` |  |
| **GET** | `/v1/agents/:id/notifications` |  |
| **PUT** | `/v1/agents/:id/budget` |  |
| **PUT** | `/v1/agents/:id/connections/:connId` |  |
| **POST** | `/v1/routine-actions` |  |
| **GET** | `/v1/agents/{id}/threads` |  |
| **GET** | `/v1/me/preferences` |  |
| **PUT** | `/v1/me/preferences` |  |
| **PUT** | `/v1/agents/:id/computer/package-settings` |  |
| **GET** | `/v1/admin/users` | Admin only (403 otherwise): list pending sign-ups |
| **POST** | `/v1/admin/users/:id/approve` | Admin only: approve a sign-up |
| **POST** | `/v1/admin/users/:id/reject` | Admin only: reject a sign-up |
| **GET** | `/v1/computer` |  |
| **POST** | `/v1/computer/restart` |  |
| **GET** | `/v1/computer/packages` |  |
| **POST** | `/v1/computer/packages/offers/:offerId` |  |
| **DELETE** | `/v1/computer/packages/:name` |  |
| **PUT** | `/v1/computer/package-settings` |  |
| **PUT** | `/v1/model-providers/:provider/auth-mode` |  |
| **GET** | `/v1/tasks/:id/sub-agents` | List sub-agents for a task (client: apps/web-app/src/subAgentsApi.ts; response: packages/api-contract/src/sub-agents.ts) |
| **POST** | `/v1/tasks:cancel` |  |
| **GET** | `/v1/computer/wakes` |  |
| **POST** | `/v1/computer/wakes/:wakeId/cancel` |  |
| **GET** | `/v1/me/setups` | List the built-in setups (flag-listed ones only while NATIVE_DEVELOPMENT is on) and the user's saved setups, each with what it adds over the user's new-agent tool defaults |
| **POST** | `/v1/me/setups` | Save an agent's current tools, enabled agent-level skills and sub-agent setting as a setup (max 20 per user) |
| **DELETE** | `/v1/me/setups/:key` | Delete a saved setup; agents that applied it keep their recorded additions |
| **GET** | `/v1/agents/:id/setup` | The agent's current setup (key, sub-agent setting, the tool actions it added, and its skills not yet written as pendingSkills) |
| **GET** | `/v1/agents/:id/setup/preview` | What applying setup ?key= would add, remove and switch on or off |
| **PUT** | `/v1/agents/:id/setup` | Apply a setup: subtract the current setup's additions, add the new setup's actions, one new definition version; then replace the setup's skill rows (never over the user's own) |
| **DELETE** | `/v1/agents/:id/setup` | Remove the setup: subtract exactly its recorded additions (never restores defaults), clear spec.setup and the setup's skill rows |
| **PUT** | `/v1/me/skills/:key/default` | Set the user's default (on or off) of a skill for every agent without its own setting |
| **DELETE** | `/v1/me/skills/:key/default` | Clear the user's default of a skill (back to the built-in default) |
| **GET** | `/v1/agents/:id/plans` | The agent's development plans, newest first (optionally only those of one thread), each with what it waits on from the user and whether it is stalled |
| **GET** | `/v1/plans/:id` | One plan: tasks by wave, self-run checks, reviews with their commit range, findings, notes and decisions, the repo map, model rounds and tokens, and the version an approval covers |
| **POST** | `/v1/plans/:id/approve` | The user approves a plan marked risky, for the version they were shown |
| **POST** | `/v1/plans/:id/risk/clear` | The user says a declared risk flag does not apply; with no flag left the plan needs no approval |
| **POST** | `/v1/plans/:id/findings/:fid/acknowledge` | The user acknowledges a blocking review finding the lead closed with a reason, so the plan may ship |
| **POST** | `/v1/plans/:id/checks/decision` |  |
| **PUT** | `/v1/plans/:id/checks/setting` |  |
| **PATCH** | `/v1/plans/:id/checks/:checkId` |  |
| **DELETE** | `/v1/plans/:id/checks/:checkId` |  |
| **GET** | `/v1/me/retrieval` | The user's retrieval status: embedding choice, the deployment's and the effective embedding model, indexed counts per source, pending and embedded (404 while NATIVE_DEVELOPMENT is off) |
| **PUT** | `/v1/me/retrieval` | Set the user's embedding choice under a version check: off (the default), the deployment's model, or an own provider and model; keyword search needs no model |
| **GET** | `/v1/agents/:id/pins` | The documents pinned to the agent, with the characters used and the cap |
| **POST** | `/v1/agents/:id/pins` | Pin a shared file (text or PDF text) or typed text as a snapshot; untrusted until the user says otherwise |
| **PATCH** | `/v1/agents/:id/pins/:pinId` | Mark a pin trusted or untrusted |
| **POST** | `/v1/agents/:id/pins/:pinId/refresh` | Take a new snapshot of a file pin; a changed text is untrusted again |
| **DELETE** | `/v1/agents/:id/pins/:pinId` | Remove a pin |
| **GET** | `/v1/me/development` | The user's development settings at their own level: every setting that is on, with its value and source (404 while NATIVE_DEVELOPMENT is off) |
| **PUT** | `/v1/me/development` | Set or clear the user's own development settings; a change that loosens a safeguard needs a step-up sign-in (403 step_up_required) |
| **GET** | `/v1/agents/:id/development` | One agent's effective development settings, each with its source: this agent, the user's level or the default |
| **PUT** | `/v1/agents/:id/development` | Set or clear one agent's own development settings; a change that loosens a safeguard needs a step-up sign-in (403 step_up_required) |
| **GET** | `/v1/me/development/standards` | The user's own standards document ({} when none); 404 while NATIVE_DEVELOPMENT is off |
| **PUT** | `/v1/me/development/standards` | Store or clear the user's standards document, checked against the standards catalogue (422 standards_invalid) |
| **GET** | `/v1/agents/:id/development/standards` | One agent's override standards document ({} when none) |
| **PUT** | `/v1/agents/:id/development/standards` | Store or clear one agent's override standards document (422 standards_invalid) |
| **POST** | `/v1/plans/:id/standards/decide` | Approve or reject the values of the plan's repository standards file that wait for the user, bound to the sha256 shown (409 standards_changed, 404 standards_none); answers the PlanDetail |
| **GET** | `/v1/me/dev-settings` | Read the user's development follow-up setting (runtime.dev_settings_for over runtime.dev_setting; the defaults while the user has no value) |
| **PUT** | `/v1/me/dev-settings` | Update the user's development follow-up setting through runtime.dev_user_setting_set, which writes runtime.dev_setting |
| **GET** | `/v1/agents/:id/budget` | Agent's daily/monthly limits, spend today and this month, and where the limit comes from (agent, user_default, deployment_default, none) |
| **DELETE** | `/v1/agents/:id/budget` | Remove the agent's own budget so the user default or deployment default applies |
| **GET** | `/v1/me/agent-budget-default` | User's default agent budget and the deployment default |
| **PUT** | `/v1/me/agent-budget-default` | Set the user's default agent budget (expected_version; 409 version_conflict) |
| **DELETE** | `/v1/me/agent-budget-default` | Clear the user's default so the deployment default applies |
| **PUT** | `/v1/agents/:id/handle` | Change an agent's handle |
| **GET** | `/v1/threads/:id/state` | The thread's stored state (title, archive flag, goal), or the defaults at version 0 |
| **PATCH** | `/v1/threads/:id` | Set the title, archive flag or goal of a 1:1 thread, or the goal of a room, under expected_version (409 version_conflict) |
| **POST** | `/v1/threads/:id:fork` | Start a new 1:1 thread with the parent's history up to atMessageId (201 {threadId}) |
| **POST** | `/v1/threads/:id:compact` | Record thread.compact_requested for Agent Runtime to summarise older turns (202) |
| **GET** | `/v1/threads/:id/context` | Input tokens of the thread's newest model call against the model's context window |
| **PUT** | `/v1/agents/:id/effort` | Set or clear (null) the agent's reasoning effort under expected_version |
| **POST** | `/v1/feedback` | File the caller's feedback report (201 {id}; 429 over the hourly limit) |
| **GET** | `/v1/admin/feedback` | Admin only: every user's feedback reports, newest first, paged |
| **POST** | `/v1/rooms/:id/pauses` | Pause a room for the user (appends room.paused) |
<!-- generated:end comp:platform-api -->

### Thread history pages (`GET /v1/threads/:id/events`)

Besides `after` / `limit` (forward paging, `{events, nextAfter}`), the route reads history newest page first:

- `?latest=true&messages=<n>` → `{events, prevBefore, openTasks, endedTasks}`; `?before=<ULID>&messages=<n>` → `{events, prevBefore, endedTasks}`. `messages` is 1..100, default 30.
- A page ends just before `before` (or at the newest event) and starts at the `n`-th newest message (`message.received`, `agent.reply`, or an agent message shown in the thread). `events` holds every thread item in between, in ascending id order, with the same item shapes as forward paging, at most 500 events (then the page is shorter).
- `prevBefore` (string or null) is the `before` of the next older page; null only at the start of the thread. A page can be empty while `prevBefore` is set: keep paging until it is null.
- `openTasks` (latest page only): the `task.created` events, older than the page, of the thread's tasks not yet completed, failed or cancelled.
- `endedTasks` (every page): the `task.created` events, older than the page, of the thread's tasks whose `task.completed`, `task.failed` or `task.cancelled` is in `events`. Apply them before `events` so a failure or stop finds its task; they are not page items (a later page or `after` read returns them again as items).
- 400 `invalid_latest`, `invalid_before`, `invalid_messages`, or `mixed_cursors` (`latest` with `before`, either with `after` or `limit`, or `messages` alone).

### Agent spend budget

`GET /v1/agents/:id/budget` returns the agent's budget with the limits in force. The top-level `daily_usd_micros` / `monthly_usd_micros` are only the agent's own saved limits (`null` for a never-saved budget, which does not mean unlimited); `effective` is what is enforced. `source` says where those limits come from: `agent` (the agent's own saved budget), `user_default` (the caller's default), `deployment_default` (the deployment's `AGENT_DEFAULT_*_BUDGET_USD_MICROS` fail-safe) or `none` (no limit). `effective` = `{daily_usd_micros, monthly_usd_micros}` holds the limits in force (`null` = no limit for that period). `spent_today_usd_micros` and `spent_month_usd_micros` are the spend in `timezone`.

`DELETE /v1/agents/:id/budget` removes the agent's own budget (204), so the user default or the deployment default applies from then on.

### User agent budget default

`GET /v1/me/agent-budget-default` returns the caller's default budget (`daily_usd_micros`, `monthly_usd_micros`, `version`, `saved`) and the deployment default (`deployment`, the `AGENT_DEFAULT_*` limits). `saved: false` means the deployment default applies.

`PUT /v1/me/agent-budget-default` body `{daily_usd_micros, monthly_usd_micros, expected_version}` saves the default. A stale `expected_version` answers 409 `version_conflict`.

`DELETE /v1/me/agent-budget-default` clears the user's default (204), so the deployment default applies.

 `check_setup` and the answer of the checks routes carry `health`: the slowest tests, the flaky tests (a test name that failed in one run and passed in another run of the same commit), the flaky checks and the checks over their time budget, or `{state:'unavailable'}` when the lists could not be read.

Admin = verified email (`email_verified` strictly `true`) whose lowercased address is in `MAGNET_ADMIN_EMAILS` (comma-separated; empty or unset means nobody). Others get `403 {error: "forbidden"}`. Every authenticated route answers `403 {error: "account_pending"}` or `{error: "account_rejected"}` until the account is approved; the WebSocket streams refuse the same way (events stream: error frame then close 4403; computer stream: HTTP 403 before upgrade).

### Ship gate (`/v1/plans/:id/gate/acknowledge`, `/v1/agents/:id/dev-gate`)

All three routes exist only while `NATIVE_DEVELOPMENT` is on (off: `404 not_found`) and act for the signed-in user only.

- `POST /v1/plans/:id/gate/acknowledge` body `{commit}` (a 40-character lowercase hex commit): the user acknowledges the check-defining files of the commit they saw. Answers `200 {state, commit, acked_at}`; the gate passes but the plan's status does not change. Errors: `400 invalid_id`, `422 invalid_body`, `404 plan_not_found` (unknown plan or another user's), `409 gate_not_waiting` (the gate does not wait for an acknowledgement, or the plan is shipped or abandoned), `409 gate_changed` (the gate is not the one of `commit`).
- `GET /v1/agents/:id/dev-gate`: the agent's effective switches `{require_gate, force_with_lease}` from the development settings store: the agent's value, else the user's, else false. `404 not_found` for an agent that is not the caller's.
- `PUT /v1/agents/:id/dev-gate` body `{require_gate?, force_with_lease?}` (at least one key, no other): changes the named switches and answers the new `{require_gate, force_with_lease}`. Switching `require_gate` off while its effective value is on (also from the user's level) needs a recent step-up: without it `403 step_up_required` and nothing changes. Switching it on and `force_with_lease` need none. Errors: `400 invalid_id`, `422 invalid_body`, `404 not_found` (the agent is not the caller's).

`GET /v1/plans/:id` (while `NATIVE_DEVELOPMENT` is on) also carries `gate` (`commit_sha`, `state` of `passed`, `failed`, `needs_ack` or `stale`, `required`, `remote_base_sha`, `clauses`, `check_files`, `computed_at`, `acked_at`; null without a gate; a stored pass of a plan that is not ready to ship or shipped is `stale`), `dev_gate` (the agent's two effective switches; `required` of the gate is the effective `require_gate`) and `pr_blocked` (`{role, reason, at}` of the newest pull-request step the agent could not take in the last 7 days, for no repository or the plan's; only for a plan that is ready to ship, else null). `needs` answers `gate_ack` while the gate waits for the user and `pr_blocked` while `pr_blocked` is set; the plan list answers both with one query for all listed plans. Applying the Developer setup to an agent that has no switch row yet (on create or by `PUT /v1/agents/:id/setup`) switches `require_gate` on once; an existing row is never changed and removing the setup changes nothing.

### Computer wakes (`/v1/computer/wakes`)

Both routes act for the signed-in user only; no user id is read from the request. Neither wakes the VM.

- `GET /v1/computer/wakes?agent_id=<ULID>`: the caller's pending wakes, soonest deadline first, at most 50 (`MAX_LISTED_WAKES`; there is no cursor). `agent_id` is optional and limits the list to one agent. Answers `200 {wakes: [{id, agent_id, kind, program_name, note, deadline_at, created_at}]}`; `note` is the agent's untrusted plain text.
- `POST /v1/computer/wakes/:wakeId/cancel`: cancels one pending wake. Answers `204` with no body.

Errors: `400 invalid_id` (`agent_id` or `wakeId` is not a ULID), `404 wake_not_found` (cancel only: the caller has no such pending wake), `503 computer_unavailable` (no computer available), `502`/`503` for an upstream Computer Runtime failure.

### Threads (`/v1/agents/:id/threads`, `/v1/threads/:id...`)

Every route acts for the signed-in user only. A thread id, agent id or message id that is not a ULID answers `400 invalid_id` (path) or `400 invalid_argument` (body); a malformed body answers `400 invalid_argument` with `fields`, and one over 16 KiB `413 payload_too_large`.

- `GET /v1/agents/:id/threads?limit=&include_archived=`: the caller's 1:1 threads with the agent, newest activity first. Each `{thread_id, last_event_id, last_activity_at, title?, preview?, archived}`: `title` is the thread's stored title, else its first user message cut to 80 characters; `preview` is its newest message or agent reply cut to 120. Archived threads are left out unless `include_archived=1` (or `true`); any other value than `0`, `false`, `1`, `true` answers `400 invalid_include_archived`.
- `GET /v1/threads/:id/state`: `{thread_id, agent_id, title, archived_at, goal, parent_thread_id, parent_cutoff_at, version}`. A thread with no stored state answers its defaults: every field null and `version: 0`.
- `PATCH /v1/threads/:id` body `{title?, archived?, goal?, expected_version}` (strict; `goal: null` clears it): changes the named fields and answers `200` with the new state. `expected_version` is the version last read (`0`: no stored state). For a 1:1 thread the stored `agent_id` is the thread's agent; for a room only `goal` may be set (`title` or `archived` answer `400 invalid_argument`: a room's title and archive are set through the rooms API). Errors: `404 not_found` (not the caller's 1:1 thread or room), `409 version_conflict` with the current `state`.
- `POST /v1/threads/:id:fork` body `{agentId, atMessageId}`: 1:1 threads only. Creates a new thread whose history is the parent's up to `atMessageId` (a `message.received` or `agent.reply` of the thread) and answers `201 {threadId}`. Its state has `parent_thread_id`, `parent_cutoff_at`, the agent and the title `Fork of <parent title>`. `parent_cutoff_at` (millisecond precision) is the time the message's history turns were written: a reply's own time; for a user message, the time of its task's reply (so that reply comes along too), or the message's own time while it has no reply. Events of the parent up to and including `parent_cutoff_at` belong to the fork's history; the fork's own `GET /v1/threads/:id/events` returns only its own events. Errors: `404 not_found` (not the caller's 1:1 thread with `agentId`, or the message is not in it).
- `POST /v1/threads/:id:compact` body `{agentId?}` (or none): records `thread.compact_requested`; agent-runtime summarises the older turns and appends `thread.compacted`, which thread history returns. Answers `202 {threadId, agentId}`. A 1:1 request is for the thread's agent (a given `agentId` must be it); a room request names a member, or none (`agentId: null`, the runtime picks the lead). Errors: `404 not_found` (not the caller's thread, or `agentId` is not its agent or a member of the room).
- `GET /v1/threads/:id/context`: `{inputTokens, contextWindow, model, at, estimated}` at the newest model call of the thread's newest task (side questions left out): the first call's input tokens and model, and the model catalogue's context length for that provider and model. Without a catalogue value `contextWindow` is 200000 and `estimated` true. A thread with no task, or whose newest task has made no model call yet, answers `inputTokens: 0`, `model` and `at` null.

### Agent effort (`PUT /v1/agents/:id/effort`)

Body `{effort, expected_version}` (strict): `effort` is `low`, `medium` or `high`, or `null` to restore the model's default; `expected_version` is the agent's `version` last read (>= 1). Answers `200` with the agent. Agent bodies (`GET /v1/agents/:id`, the agent list and the agent writes) carry `effort` only while one is set, and each model of `GET /v1/models` carries `supports_effort`, plus `context_length` when known.

A non-null effort is checked against the agent's current model (its pinned model, else the one the model gateway resolves) in the caller's model catalogue: a model listed without effort support answers `422 effort_unsupported`. A model the catalogue does not list, or an agent for which no model resolves, is not refused; neither is any request on a deployment without a model gateway. Clearing (`null`) is never checked.

Errors: `400 invalid_id`, `400 invalid_body`, `404 not_found`, `409 version_conflict` with the current `agent`, `413 payload_too_large`, `502 agent_read_failed` (saved, but the agent could not be read back), `502`/`503` for a registry or model gateway failure (`503 unavailable` also when the model cannot be resolved or a degraded catalogue lists it without effort support), `503 agent_admin_unavailable`.

### Feedback (`POST /v1/feedback`, `GET /v1/admin/feedback`)

- `POST /v1/feedback` body `{kind, text, threadId?, agentId?, client?}` (strict): `kind` is `bug`, `idea` or `other`; `text` is 1..5000 characters after trimming; `threadId` and `agentId` are ULIDs (not checked for existence or ownership); `client` is `{userAgent?, path?, appVersion?}`. The query and fragment of `client.path` are removed before it is stored. Answers `201 {id}`. A user may file 10 reports in any hour, counted in the database; further ones answer `429 rate_limited` with `Retry-After` (seconds). Errors: `400 invalid_argument` with `fields` (also for a NUL character), `413 payload_too_large` (over 48 KiB).
- `GET /v1/admin/feedback?limit=&before=` (administrators only, else `403 forbidden`): every user's reports, newest first: `{reports: [{id, user_id, kind, text, thread_id, agent_id, client, created_at}], nextBefore}`. `limit` defaults to 50 and is clamped to 200; pass `nextBefore` as `before` for the next page (`null`: no further page expected; a full last page answers one more, empty, page). Errors: `400 invalid_limit`, `400 invalid_before`.

### Room pauses (`/v1/rooms/:id/pauses`)

Both routes act for the signed-in user only; another user's room answers `404 not_found`.

- `POST /v1/rooms/:id/pauses` (no body): pauses the room so its agents start no new work. A new wake into the paused room is held before the Policy Guard or a work-item wake budget is asked, so it raises no approval card and no budget notice; the resume asks them as for a live wake. Tasks already running when the pause starts finish their work, so their own steps can still raise approval cards while the room is paused. Answers `200 {pause: {id, correlationId}, alreadyPaused}`; `correlationId` is the pause's id. A room already paused answers the pause in force with `alreadyPaused: true` and records nothing, also when two calls race. Errors: `400 invalid_id`, `404 not_found`, `409 room_archived`.
- `POST /v1/rooms/:id/pauses/:correlationId/resume`: ends a user pause or a loop-guard (hop limit) pause. Answers `200 {resumedAgentIds, skippedAgentIds, alreadyResumed}`: the agents the pause held that are still in the room are woken again, those that left are skipped. A user pause that held no agent resumes with both lists empty. A repeat call answers both lists empty with `alreadyResumed: true`. Errors: `400 invalid_argument`, `404 not_found` (unknown pause).
- `GET /v1/rooms/:id` carries `active_pause`: the pause in force (`{id, correlationId}`), or null.
