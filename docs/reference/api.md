<!-- generated:start cap:api-intro -->
# API Reference

Endpoints **declared on the architecture canvas** (`endpoints` widgets) - not extracted from source. Reconciliation against live routes is tooling-owned and will operate inside these same generated blocks.
<!-- generated:end cap:api-intro -->


<!-- generated:start comp:event-ingestion -->
## Ingress Gateway (`event-ingestion`)

| Method | Path | Description |
|---|---|---|
| **POST** | `/v1/messages` | Chat messages posted by the Web App (apps/web-app/src/api.ts postMessage) |
| **POST** | `/v1/channel-messages` | mTLS, channel-gateway only: verified channel message → message.received (source=<channel>, trust=user, payload.channel) |
<!-- generated:end comp:event-ingestion -->

## Channel Gateway (`channel-gateway`)

A separate service. `:channel` is one of the configured adapters: `slack`, `teams`, `email` or `sms`.

| Method | Path | Description |
|---|---|---|
| **POST** | `/channels/:channel/webhook` | Signed inbound webhooks for Slack (events + interactivity), Teams (Bot Framework), email (Mailgun) and SMS (Twilio). Untrusted: verified, normalised and capped. Only linked senders are forwarded; `link` issues a link code; approval replies go to Policy Guard |
| **POST** | `/internal/notify` | mTLS, agent-runtime only: deliver a reply, approval prompt or digest to a destination the user owns |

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
| **POST** | `/v1/approvals/:id/decision` | Approve or deny (forwarded to Policy Guard; step-up for high risk) |
| **GET** | `/v1/me` | Signed-in user's profile and default agent (used by the web app's getMe) |
| **GET** | `/v1/threads/:id/events` | Paginated thread events; the web app pages through it to catch up on events missed during a reconnect. |
| **GET** | `/v1/agents` | Paginated list of the caller's agents |
| **GET** | `/v1/stream` | WebSocket: auth frame then user-scoped live events |
| **GET** | `/v1/approvals` | List the caller's approvals, paged (filters: threadId, status, after, limit); RLS-scoped to the user |
| **GET** | `/v1/channel-identities` | List the user's linked channel identities |
| **POST** | `/v1/channel-links/preview` | Preview the identity behind a link code |
| **POST** | `/v1/channel-links/confirm` | Confirm a link code (needs a fresh step-up; 401 `step_up_required`) |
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
| **GET** | `/v1/routines/:rid/grant` | The routine's active grant (RoutineGrant) plus `state` (`active`, `expired` or `spec_changed`; `spec_changed` wins when both apply) and `now`, the server clock; 404 `no_grant` when none (#860). `created_at`, `expires_at` and `now` are **epoch seconds** (integers), not ISO strings like a routine's `created_at`. `state` is for display only. The Policy Guard enforces a grant only with `ROUTINE_GRANT_MODE=enforce`; the shipped default, `shadow`, only logs. |
| **PUT** | `/v1/routines/:rid/grant` | Issue a grant `{spec_hash, commands, hosts, limits, ttl_s}` → 201. Needs a fresh step-up (403 `step_up_required`). The server sets `created_at` and `expires_at` (epoch seconds; `ttl_s` is seconds, 1 to 2592000); `spec_hash` is the one a routine response carries; 409 `spec_changed`; 400 on any other field or a grant outside the contract, with `fields` naming the entry (`commands.1.action`) and why (e.g. root is never granted, the real desktop is never granted). Revokes the active grant. The Policy Guard enforces it only with `ROUTINE_GRANT_MODE=enforce`; the shipped default, `shadow`, only logs. |
| **DELETE** | `/v1/routines/:rid/grant` | Revoke the active grant → 204; 404 `no_grant`. |
| **POST** | `/v1/account/erasure` | File an account erasure request (#1430 E2): needs a fresh step-up (403 `step_up_required`); no body field is accepted (400). 202 `{id, grace_until}` (14 days from the database clock); 409 `erasure_pending` with `grace_until` while one is open; 429 `rate_limited` with `Retry-After` over 5 an hour; 503 `erasure_unavailable`. No data is deleted yet, but the account is blocked while the request is open: every authenticated route except GET and DELETE on this path answers 403 `account_erasure_pending`, a second POST too. Another instance that still has the account cached accepts all routes for up to 30 s; a second POST there gets the 409, as it does in a race. Shortly afterwards unfinished tasks are cancelled and running computers are put to sleep, on a best-effort basis. |
| **DELETE** | `/v1/account/erasure` | Cancel the pending request (fresh step-up) → 200 `{id, state}`; 404 `no_pending_request`. |
| **GET** | `/v1/account/erasure` | The latest request `{id, state, requested_at, grace_until, cancelled_at}`, or `{state: "none"}`. |
| **POST** | `/v1/rooms/{roomId}/pauses/{correlationId}/resume` | End a room pause and wake the agents it held. See Room pauses below. |
| **GET** | `/v1/agents/:id/tools/:toolId/permissions` | Read a tool's per-action permission levels for an agent |
| **PUT** | `/v1/agents/:id/tools/:toolId/permissions` | Set the per-action permission (allow \| ask \| deny) for one of an agent's tools |
| **PUT** | `/v1/me/default-agent` | Set the user's default agent. 200 `{defaultAgentId}`. |
| **DELETE** | `/v1/agents/:id/computer/own` | Delete the agent's own computer when it is not in use. 204; 409 `own_computer_in_use`. |
| **GET** | `/v1/agents/:id/computer/packages` | Packages the user approved, the open reinstall offer or null, whether the computer is shared, and `autoReinstall`. |
| **POST** | `/v1/agents/:id/computer/packages/offers/:offerId` | Answer a reinstall offer: `{reinstall, forget}`, two lists of package names. 202 `{status}`; 409 `offer_not_pending`. |
| **DELETE** | `/v1/agents/:id/computer/packages/:name` | Remove a package from the user's approved list. It is not uninstalled. 204; 404 `not_found`. |
| **GET** | `/v1/me/system-guidance` | The system guidance sections with their text. |
| **PUT** | `/v1/me/system-guidance/:key` | Replace the text of one section with the user's own `{text}`. |
| **DELETE** | `/v1/me/system-guidance/:key` | Put one section back to its built-in text. 204. |
| **GET** | `/v1/me/tools` | The first-party tools, their actions and risk, and whether new agents get them. |
| **PUT** | `/v1/me/tools/:id` | Set `{includeInNewAgents}` for one tool. Existing agents do not change. |
| **DELETE** | `/v1/me/tools/:id` | Clear the user's choice for one tool. 204. |
| **GET** | `/v1/me/agent-templates` | Built-in agent templates with the user's changes applied, then custom templates. |
| **POST** | `/v1/me/agent-templates` | Create a custom template. 201; 409 `template_limit`. |
| **PUT** | `/v1/me/agent-templates/:key` | Change a custom template, or save an override of a built-in one. |
| **DELETE** | `/v1/me/agent-templates/:key` | Delete a custom template, or drop the override of a built-in one. 204. |
| **POST** | `/v1/me/agent-templates:reset` | Drop every override of a built-in template. 204. |
| **GET** | `/v1/me/skills` | Built-in and custom skills of the user. |
| **POST** | `/v1/me/skills` | Create a custom skill. 201. |
| **POST** | `/v1/me/skills:reset` | Put every built-in skill back to its default text. 204. |
| **PUT** | `/v1/me/skills/:key` | Change a custom skill, or save an override of a built-in one. 404 `unknown_skill`. |
| **DELETE** | `/v1/me/skills/:key` | Delete a custom skill, or put a built-in one back to its default text. 204. |
| **GET** | `/v1/agents/:id/skills` | The skills of one agent and whether each is on. |
| **PUT** | `/v1/agents/:id/skills/:key` | Switch a skill on or off for one agent. |
| **GET** | `/v1/secrets` | The caller's secrets without values (filters: `status`, `taskId`). |
| **GET** | `/v1/secrets/where` | For each of the caller's set secrets, the computers it reaches (`shared` or `own`) and its state on each (`attached`, `withheld_shared_computer`, `needs_window`), by the egress proxy's rule (a secret ticked for agents is `needs_window` on the shared computer, root or not; an ask-each-time secret is `needs_window` on an own computer too; `withheld_shared_computer` is no longer sent, and `rootNow`/`rootBefore` only drive the warning); 502/503 when the placement or the registry cannot answer |
| **POST** | `/v1/secrets` | Create a secret; scheme `headers` takes `injections` and `values` instead of `value` |
| **PUT** | `/v1/secrets/:id/value` | Set a secret's `value`, or the `values` of a `headers` secret (one per stored header, in order) |
| **PATCH** | `/v1/secrets/:id/routing` | Change a secret's routing: body (strict, at least one of) `pathPrefixes`, `agentIds`, `unscopedDefault`, `respectExistingAuth`, `askEachTime`, `allowUnattended` (default false: lets an unattended routine run open a secret window for `exec` with `with_secret`; it is not read for an unattended task that does not come from a routine, such as a wake set from a chat). Turning `askEachTime` off or `allowUnattended` on needs a fresh step-up, else 403 `step_up_required`. `allowUnattended` and `askEachTime` cannot both be on: 400 from the request check, 409 `unattended_exclusive` against the stored row. 409 `secret_revoked` for a revoked secret |
| **GET** | `/v1/secrets/:id/public-values` | The non-secret header values of the caller's set `headers` secret; empty when pending or another scheme |
| **DELETE** | `/v1/secrets/:id` | Revoke a secret. The row stays, with status `revoked`. 204. |
| **POST** | `/v1/shared-files:upload` | Upload a chat attachment. See Chat attachment upload above. |
| **PUT** | `/v1/agents/:id/tools` | Replace the agent's tool grants: `{tools: [{tool_id, version, actions}], expected_version, acknowledge?}`. 422 when a tool cannot be granted, for example because it is unknown or not approved. |
| **GET** | `/v1/agents/:id/usage` | Token use and cost of an agent in total and per model (`from`, `to`; default the last 30 days, at most 93). |
| **GET** | `/v1/connections` | The caller's connections, with the number of pending tool changes and paused tools. |
| **PUT** | `/v1/agents/:id/delegates` | Set which agents this agent may delegate to. Returns `{agent_id, version, can_delegate_to}`. |
| **POST** | `/v1/agents/:id:unarchive` | Restore an archived agent (optional `expected_version` query). 200 with the agent. |
| **POST** | `/v1/tasks/:taskId/feedback` | The caller's thumbs `up` or `down` on a finished task: `{verdict}`. 200 `{taskId, verdict}`. |
| **GET** | `/v1/computer/stream` | WebSocket: the live view of an agent's desktop (`?ticket=&agent=`). The ticket comes from `POST /v1/agents/:id/computer/view-ticket`. |
| **GET** | `/v1/gate/status` | Destination gate mode, the skip-all switch, and the agents with an override or their own skip-all. |
| **GET** | `/v1/me/review/summary` | Number of pending skill proposals: `{pending_count}`. |
| **DELETE** | `/v1/secrets/:id/record` | Delete the row of a revoked secret for good, so its name can be used again. 204; 409 `secret_not_revoked`; 404 `unknown_secret`. |
| **GET** | `/v1/me/skills/:key/versions` | Saved versions of a skill, newest first. 404 `unknown_skill`. |
| **GET** | `/v1/agents/:id/notifications` | An agent's quiet hours, time zone and batch window, with a `version`. |
| **PUT** | `/v1/agents/:id/budget` | Set the agent's own spend budget. See Agent spend budget below. |
| **PUT** | `/v1/agents/:id/connections/:connId` | Give the agent the tools of a connection: read actions only, or all actions with `{write: true}`. |
| **POST** | `/v1/routine-actions` | mTLS, agent-worker only: carry out a routine change an agent asked for. Not reachable with a user token. |
| **GET** | `/v1/agents/{id}/threads` | The caller's 1:1 threads with the agent, most recent activity first (`limit`, `include_archived`). |
| **GET** | `/v1/me/preferences` | The theme: `{theme}` is `auto`, `light` or `dark`. |
| **PUT** | `/v1/me/preferences` | Set the theme: `{theme}`. |
| **PUT** | `/v1/agents/:id/computer/package-settings` | Set `{autoReinstall}`: reinstall approved packages without asking. If a missing package came from a local `.deb` file, an offer is opened instead. One setting per user, for all their computers. |
| **GET** | `/v1/admin/users` | Admin only (403 otherwise): list pending sign-ups |
| **POST** | `/v1/admin/users/:id/approve` | Admin only: approve a sign-up |
| **POST** | `/v1/admin/users/:id/reject` | Admin only: reject a sign-up |
| **GET** | `/v1/computer` | The shared computer: whether it exists, its state and version, the agents on it, whether programs run and which agents have root. |
| **POST** | `/v1/computer/restart` | Restart the shared computer. Body `{confirm_stop_programs?, reset_system_disk?}`; returns `{vm_id, state, version}`. |
| **GET** | `/v1/computer/packages` | Approved packages and the open reinstall offer of the shared computer. |
| **POST** | `/v1/computer/packages/offers/:offerId` | Answer a reinstall offer of the shared computer: `{reinstall, forget}`. 202 `{status}`. |
| **DELETE** | `/v1/computer/packages/:name` | Remove a package from the user's approved list. It is not uninstalled. 204; 404 `not_found`. |
| **PUT** | `/v1/computer/package-settings` | Set `{autoReinstall}`. The same per-user setting as `PUT /v1/agents/:id/computer/package-settings`. |
| **PUT** | `/v1/model-providers/:provider/auth-mode` | Choose which stored sign-in a provider uses: `{authMode}`. 200 with the provider. |
| **GET** | `/v1/tasks/:id/sub-agents` | List sub-agents for a task (client: apps/web-app/src/subAgentsApi.ts; response: packages/api-contract/src/sub-agents.ts) |
| **POST** | `/v1/tasks:cancel` | Ask to cancel tasks: `{task_ids}`. 202 `{task_ids}`; 404 when one is not the caller's. |
| **GET** | `/v1/computer/wakes` | The caller's pending computer wakes. See Computer wakes below. |
| **POST** | `/v1/computer/wakes/:wakeId/cancel` | Cancel a pending wake. 204; 404 `wake_not_found`. |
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
| **POST** | `/v1/plans/:id/checks/decision` | Approve or reject proposed check commands by hash: `{approve, reject}`. |
| **PUT** | `/v1/plans/:id/checks/setting` | Set `{no_checks}` for the repository of the plan. |
| **PATCH** | `/v1/plans/:id/checks/:checkId` | Change an approved check: `{enabled?, paths?}`. |
| **DELETE** | `/v1/plans/:id/checks/:checkId` | Remove an approved check. |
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

## More Platform API routes

These rows are written by hand from the handlers in `services/platform-api/src`. The canvas does not have them.

### Agents

| Method | Path | Description |
|---|---|---|
| **POST** | `/v1/agents` | Create an agent. 201. |
| **PATCH** | `/v1/agents/:id` | Change the title, description or instructions under `expected_version`. |
| **DELETE** | `/v1/agents/:id` | Archive an agent (optional `expected_version` query). 204; 409 for the default agent or a stale version. |
| **DELETE** | `/v1/agents/:id/permanent` | Delete an archived agent for good, with its memories, pins, routines, room memberships, own computer and own folder in the shared files. The shared computer stays. 204; 409 `not_archived`; 503 `computer_unavailable`. |
| **POST** | `/v1/agents:bootstrap` | Create the first agent of a new user, once. 200 `{status, agentId}` with `status` `created` or `done`; 503 `agent_admin_unavailable`; 502 `bootstrap_failed`. |
| **GET** | `/v1/agents/:id/tools` | The agent's tool grants and definition version. A missing or revoked tool has `available: false`. |
| **GET** | `/v1/agents/:id/delegates` | The agents this agent may delegate to. |
| **PUT** | `/v1/agents/:id/notifications` | Set an agent's quiet hours, time zone and batch window under a version check. |
| **GET** | `/v1/agents/:id/approvals` | The agent's approvals, paged (`status`, `pageToken`, `limit`). `status` is `pending`, `approved`, `denied`, `expired` or `consumed`. |
| **GET** | `/v1/agents/:id/memories` | The agent's memories, paged (`limit` at most 100). |
| **POST** | `/v1/agents/:id/memories` | Add a memory: `{kind, content}`. 201; 409 `memory_limit_reached`. |
| **PATCH** | `/v1/agents/:id/memories/:memoryId` | Change the kind or content under `expected_version`. 409 `version_conflict`. |
| **DELETE** | `/v1/agents/:id/memories/:memoryId` | Delete a memory. 204. |

### Agent computers

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/agents/:id/computer` | State of the agent's computer, who holds the input (`lock_version`, `control_requested`) and whether computers are available. |
| **POST** | `/v1/agents/:id/computer/view-ticket` | A single-use ticket for the live view, valid 60 seconds. Starts the computer if needed. 409 `computer_not_ready`. |
| **POST** | `/v1/agents/:id/computer/control` | Take over or hand back the input: `{action: "take_over"\|"hand_back", lock_version, viewer_id?}`. |
| **GET** | `/v1/agents/:id/computer/settings` | Computer settings of the agent: own or shared computer, root and size. |
| **PUT** | `/v1/agents/:id/computer/settings` | Change them under `expected_version`; applies on the next wake. 409 `version_conflict`; allowing root can need a fresh step-up (403 `step_up_required`). |
| **POST** | `/v1/agents/:id/computer/restart` | Restart the computer: `{confirm_stop_programs?, reset_system_disk?}`. `confirm_stop_programs` defaults to `false`. |

### Rooms

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/rooms` | The caller's rooms, paged (`limit`, `pageToken`). |
| **POST** | `/v1/rooms` | Create a room: `{title, agent_ids, lead_agent_id?, wake?}`. 201. |
| **GET** | `/v1/rooms/:id` | One room with its members and `active_pause`. |
| **PATCH** | `/v1/rooms/:id` | Change the title, the lead or `archived` under `expected_version`. 409 `version_conflict`. |
| **DELETE** | `/v1/rooms/:id` | Delete an archived room. 204; 409 `not_archived`. |
| **PUT** | `/v1/rooms/:id/members/:agentId` | Add an agent (201) or change its wake setting (200). At most 8 agents: 409 `member_limit`. |
| **DELETE** | `/v1/rooms/:id/members/:agentId` | Remove an agent from the room. 204. |

### Tasks, threads and routines

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/tasks/:id/status` | What a task is doing now: `state` is `running`, `queued`, `awaiting_approval` or `finished`, with the current step, the step counts and an open approval or question. |
| **POST** | `/v1/questions/:id/answer` | Answer an agent's question. 409 `already_answered`. |
| **GET** | `/v1/threads/:id/decisions` | Decision records of the thread, oldest first, at most 50. |
| **GET** | `/v1/routines/:rid/runs` | Runs of a routine, newest first, including skipped runs (`limit` 1 to 200, default 50; `after`). |

### Skills and secrets

| Method | Path | Description |
|---|---|---|
| **POST** | `/v1/me/skills/:key/rollback` | Restore a saved version: `{version}`. This adds a new version. 409 `skill_gone`. |
| **POST** | `/v1/me/skills/:key/widen` | Make a skill that belongs to one agent available to all of the user's agents. 204. |
| **GET** | `/v1/me/skill-proposals` | Skills that agents proposed, newest first (`status` is `pending`, the default, or `all`). |
| **GET** | `/v1/me/skill-proposals/:id` | One proposal. |
| **POST** | `/v1/me/skill-proposals/:id/accept` | Accept a proposal, optionally with a changed `name`, `description` or `instructions`. |
| **POST** | `/v1/me/skill-proposals/:id/reject` | Reject a proposal. |
| **GET** | `/v1/secrets/:id/unattended-activity` | Unattended uses of a secret and changes to that setting, paged (`limit` 1 to 50, default 20; `before`). Returns `{rows, next}`. |

### Connectors and connections

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/connectors` | The caller's connected MCP servers and their tools. |
| **POST** | `/v1/connectors/custom/preview` | Read the tools of an MCP server before connecting: `{url, credential_handle?, api_key?, name?, header?, scheme?}`. Returns the tools and `schema_hash`. With `api_key` it also creates a connection. |
| **POST** | `/v1/connectors/custom` | Register the previewed server: `{url, prefix, credential_handle, expected_schema_hash, risk_classes, connection_id?}`. 201. |
| **GET** | `/v1/connectors/listed` | The connectors shipped with magnet, with their scopes and tools. |
| **POST** | `/v1/connectors/listed/start` | Start the sign-in for a listed connector: `{listed_id}`. Returns `{authorize_url, connection_id}`. |
| **POST** | `/v1/connectors/listed/complete` | Finish the sign-in: `{state, code}`. Returns `{connection_id, write}`. |
| **POST** | `/v1/connectors/listed/enable-write` | Start a sign-in with write scopes: `{connection_id}`. Returns `{authorize_url}`. |
| **POST** | `/v1/connections` | Connect an MCP server with an API key. 201. |
| **DELETE** | `/v1/connections/:id` | Disconnect: stop the server, remove the credential and revoke the connection. 204. A failed step answers `disconnect_incomplete`; retry. |
| **GET** | `/v1/connections/:id/changes` | Tool changes of a connection that wait for review. 409 `listed_connection_not_reviewable` for a listed connector. |
| **POST** | `/v1/connections/:id/changes/approve` | Approve the reviewed changes: `{expected_schema_hash, risk_classes}`. 409 `schema_changed_since_review`. |

### Destination gate

| Method | Path | Description |
|---|---|---|
| **PUT** | `/v1/gate/skip-all` | Set the user's skip-all switch: `{enabled}`. Turning it on needs a fresh step-up (403 `step_up_required`). |
| **PUT** | `/v1/gate/agents/:id/override` | Set the gate override of one agent: `{enabled}`. Turning it on needs a fresh step-up (403 `step_up_required`). |
| **PUT** | `/v1/gate/agents/:id/skip-all` | Set skip-all for one agent: `{enabled}`. Turning it on needs a fresh step-up (403 `step_up_required`). |
| **GET** | `/v1/gate/allowlist` | The allowed hosts. |
| **POST** | `/v1/gate/allowlist` | Allow a host for all agents or one: `{host, agentId?}`. Without `agentId` it needs a fresh step-up (403 `step_up_required`). |
| **DELETE** | `/v1/gate/allowlist/:id` | Remove an allowed host. |
| **GET** | `/v1/gate/bundles` | The named groups of hosts. |
| **POST** | `/v1/gate/bundles` | Create a bundle: `{name, hosts}`. |
| **POST** | `/v1/gate/bundles/from-template` | Create a bundle from a built-in template: `{template}`. 400 `unknown_template`. |
| **PUT** | `/v1/gate/bundles/:id` | Change a bundle. Adding hosts to an allowed bundle needs a fresh step-up (403 `step_up_required`). |
| **DELETE** | `/v1/gate/bundles/:id` | Delete a bundle. |
| **PUT** | `/v1/gate/bundles/:id/allowed` | Allow or stop allowing the hosts of a bundle: `{allowed}`. Allowing needs a fresh step-up (403 `step_up_required`). |
| **POST** | `/v1/gate/run-grants` | Allow hosts for the run of one task only: `{taskId, hosts}`. 409 `run_scope_not_enforcing` unless the Guard runs with `GATE_MODE=enforce`. |
| **GET** | `/v1/gate/tasks/:id/run` | The run of a task: `{runId, agentId, open}`. |
| **GET** | `/v1/gate/outbound` | Per agent, the tools that can reach outside hosts. |
| **GET** | `/v1/gate/pr-approval` | Pull-request approval settings `{open_pr, merge_pr}`. 404 while `NATIVE_DEVELOPMENT` is off. |
| **PUT** | `/v1/gate/pr-approval` | Set them. `open_pr` is `ask` or `auto`, `merge_pr` only `ask`; `null` clears a value. Setting `open_pr` to `auto` needs a fresh step-up (403 `step_up_required`). |
| **POST** | `/v1/plans/:id/gate/acknowledge` | See Ship gate below. |
| **GET** | `/v1/agents/:id/dev-gate` | See Ship gate below. |
| **PUT** | `/v1/agents/:id/dev-gate` | See Ship gate below. |

### Brain

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/me/brain/lessons` | Lessons in groups (`group_by` is `tool`, the default, or `program`; `include_archived`). |
| **GET** | `/v1/me/brain/lessons/:id` | One lesson and the tasks behind it. |
| **PATCH** | `/v1/me/brain/lessons/:id` | Replace the lesson text with the user's own: `{user_text, expected_version}`. This also pins it. 409 `version_conflict`. |
| **DELETE** | `/v1/me/brain/lessons/:id` | Delete a lesson. 204. |
| **POST** | `/v1/me/brain/lessons/:id/pin` | Pin a lesson, or unpin it with `{pinned: false}`. |
| **POST** | `/v1/me/brain/groups/:kind/:name/pause` | Pause learning for a tool or program. A second call resumes it. Returns `{paused}`. |
| **POST** | `/v1/me/brain/groups/:kind/:name/delete` | Delete all lessons of a tool or program. Returns `{paused}`. |
| **GET** | `/v1/me/brain/mode` | The user's brain mode: `off`, `shadow` or `on`. |
| **PUT** | `/v1/me/brain/mode` | Set it: `{mode}`. |
| **GET** | `/v1/agents/:id/brain/mode` | The brain mode of one agent. |
| **PUT** | `/v1/agents/:id/brain/mode` | Set it: `{mode}`. |
| **POST** | `/v1/me/brain/start-over` | Delete what was learned and start again: `{confirm_clear_deleted}`. 204. |
| **GET** | `/v1/me/brain/stats` | Lesson counts by state and how well lessons worked. |
| **GET** | `/v1/me/brain/thresholds` | The tuned thresholds with floor, ceiling, default and lock. |
| **GET** | `/v1/me/brain/thresholds/changes` | History of threshold changes (`limit`). |
| **POST** | `/v1/me/brain/thresholds/:name/lock` | Lock a threshold at its current value or at `{value}`. |
| **POST** | `/v1/me/brain/thresholds/:name/unlock` | Let the brain tune the threshold again. |

### Models

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/me/model-routing` | Model tiers (`fast`, `balanced`, `deep`), the decider and `allow_stronger`. |
| **PUT** | `/v1/me/model-routing` | Set them under `expected_version`. |
| **GET** | `/v1/embedding-models` | The embedding models the user can choose. |
| **GET** | `/v1/decision-providers` | Whether the `typesafe` and `openrouter` decision providers have an API key. |
| **PUT** | `/v1/decision-providers/typesafe/api-key` | Store the Typesafe API key: `{apiKey}`. |
| **DELETE** | `/v1/decision-providers/typesafe/api-key` | Remove the Typesafe API key. |
| **GET** | `/v1/decision-models` | The models that can act as decider. |

### Admin

| Method | Path | Description |
|---|---|---|
| **GET** | `/v1/admin/decisions` | Admin only: sign-up decisions, at most 50 per page. |
| **PUT** | `/v1/admin/license` | Admin only: save the license key. 409 `key_from_environment` when the server sets it. |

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

Admin = verified email (`email_verified` strictly `true`) whose lowercased address is in `MAGNET_ADMIN_EMAILS` (comma-separated; empty or unset means nobody by email). On a local install with `MAGNET_FIRST_USER_ADMIN=1` and a plain-http loopback issuer (`localhost`, `127.0.0.1` or `[::1]`), the first account is an admin too, without a verified email, if it is the only account when it claims this. Others get `403 {error: "forbidden"}`. Every authenticated route answers `403 {error}` with `account_pending`, `account_rejected`, `account_suspended` or `account_erasure_pending` unless the account is approved (GET and DELETE `/v1/account/erasure` stay open while an erasure request is open); the WebSocket streams refuse the same way (events stream: error frame then close 4403; computer stream: HTTP 403 before upgrade).

### Ship gate (`/v1/plans/:id/gate/acknowledge`, `/v1/agents/:id/dev-gate`)

All three routes exist only while `NATIVE_DEVELOPMENT` is on (off: `404 not_found`) and act for the signed-in user only.

- `POST /v1/plans/:id/gate/acknowledge` body `{commit}` (a 40-character lowercase hex commit): the user acknowledges the check-defining files of the commit they saw. Answers `200 {state, commit, acked_at}`; the gate passes but the plan's status does not change. Errors: `400 invalid_id`, `422 invalid_body`, `404 plan_not_found` (unknown plan or another user's), `409 gate_not_waiting` (the gate does not wait for an acknowledgement, or the plan is shipped or abandoned), `409 gate_changed` (the gate is not the one of `commit`).
- `GET /v1/agents/:id/dev-gate`: the agent's effective switches `{require_gate, force_with_lease}` from the development settings store: the agent's value, else the user's, else false. `404 not_found` for an agent that is not the caller's.
- `PUT /v1/agents/:id/dev-gate` body `{require_gate?, force_with_lease?}` (at least one key, no other): changes the named switches and answers the new `{require_gate, force_with_lease}`. Switching `require_gate` off while its effective value is on (also from the user's level) needs a recent step-up: without it `403 step_up_required` and nothing changes. Switching it on and `force_with_lease` need none. Errors: `400 invalid_id`, `422 invalid_body`, `404 not_found` (the agent is not the caller's).

`GET /v1/plans/:id` (while `NATIVE_DEVELOPMENT` is on) also carries `gate` (`commit_sha`, `state` of `passed`, `failed`, `needs_ack` or `stale`, `required`, `remote_base_sha`, `clauses`, `check_files`, `computed_at`, `acked_at`; null without a gate; a stored pass of a plan that is not ready to ship or shipped is `stale`), `dev_gate` (the agent's two effective switches; `required` of the gate is the effective `require_gate`) and `pr_blocked` (`{role, reason, at}` of the newest pull-request step the agent could not take in the last 7 days, for no repository or the plan's; only for a plan that is ready to ship, else null). `needs` answers `gate_ack` while the gate waits for the user and `pr_blocked` while `pr_blocked` is set; the plan list answers both with one query for all listed plans. Applying the Developer setup to an agent that has no switch row yet (on create or by `PUT /v1/agents/:id/setup`) switches `require_gate` on once; an existing row is never changed and removing the setup changes nothing.

### Computer wakes (`/v1/computer/wakes`)

Both routes act for the signed-in user only; no user id is read from the request. Neither wakes the VM.

- `GET /v1/computer/wakes?agent_id=<ULID>`: the caller's pending wakes, soonest deadline first, at most 50 (`MAX_LISTED_WAKES`; there is no cursor). `agent_id` is optional and limits the list to one agent. Answers `200 {wakes: [{id, agent_id, kind, program_name, note, deadline_at, created_at, hold}]}`; `hold` is null, or the task that holds the wake back; `note` is the agent's untrusted plain text.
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
