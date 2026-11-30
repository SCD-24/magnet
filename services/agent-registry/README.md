# agent-registry

`@magnet/agent-registry` owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval turns an agent request into an agent (users may also create agents directly via CreateAgent). Every deploy is recorded with eval status `not_required`; no eval gate blocks a deploy. Rollback re-pins the previous version (see the Agent & Tool Registry section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4060, plus gRPC (port 4101) `Principals`, `UserDirectory` (`ListAccountDecisions` is admin only: the approve/reject history, newest first, paged by cursor, joined to usernames, "Deleted user" when the account is gone; `EnsureUser` creates/links a user from an OIDC issuer+subject with a sanitised `[a-z0-9-]` username; `ResolveUser` returns NotFound when unknown), `Agents` (`ListAgents` paginated by handle, default 50, max 100; `GetAgent`, `ResolveHandle`, `GetDefaultAgent` return the agent with `instructions`/`model_class` from its active definition; all RLS-scoped per user) and `AgentAdmin` (below) when `DATABASE_URL` is set.

A new user's first agent (the Assistant) is created by platform-api on their first `GET /v1/me` through `AgentAdmin.CreateAgent`, using the same default instructions and spec as this seed (`@magnet/api-contract` `buildDefaultAgentSpec`), so seeding is only needed for extra dev agents. Seed a dev agent for a user who has logged in once (needs `DATABASE_URL` for a role that may `SET ROLE registry_owner`, e.g. the migrator): `pnpm --filter @magnet/agent-registry seed:agent --username <u> --suffix <s> [--instructions <text>]` creates handle `<u>-<s>` and sets it as default agent if none is set.

Commands: `pnpm --filter @magnet/agent-registry dev | test | lint | typecheck | build | start`.

## AgentAdmin RPCs and allowed callers

Callers are enforced by SPIFFE identity (`requireCaller`, `spiffe://magnet.local/<service>`); `user_id` is the acting user.

Handles match `^@[a-z0-9](?:[a-z0-9-]{1,37}[a-z0-9])$` (lowercased) and are unique across active handles and unexpired reservations.

Agents cannot be created or renamed to `@here`, `@everyone` or `@all` (any case): `CreateAgent`, `ApproveAgentRequest` and `RenameHandle` return `AlreadyExists` (`handle is reserved`). An existing agent that already has one keeps it and still resolves; startup logs one warning per such agent.

| RPC                     | Allowed callers                             |
| ----------------------- | ------------------------------------------- |
| CreateAgent             | platform-api                                |
| GetAgent                | platform-api                                |
| ListAgents              | platform-api                                |
| RenameHandle            | platform-api                                |
| ArchiveAgent            | platform-api                                |
| UnarchiveAgent          | platform-api                                |
| SetDefaultAgent         | platform-api                                |
| ResolveHandle           | channel-gateway, platform-api               |
| CreateDefinitionVersion | platform-api                                |
| GetDefinition           | platform-api, agent-runtime, task-scheduler |
| DeployDefinition        | platform-api                                |
| RollbackDeployment      | platform-api                                |
| SetAgentModel           | platform-api                                |
| SetAgentEffort          | platform-api                                |
| SetAgentTools           | platform-api                                |
| UpdateAgentProfile      | platform-api                                |
| CreateAgentRequest      | policy-guard                                |
| ListAgentRequests       | platform-api                                |
| ApproveAgentRequest     | platform-api                                |
| RejectAgentRequest      | platform-api                                |
| ListTriggerSources      | task-scheduler                              |

### Archiving an agent

`ArchiveAgent(user_id, agent_id, expected_version)` soft-deletes an agent (issue #266) in one transaction: the row is locked, `expected_version` must equal the active definition version (`Aborted version_conflict`), the user's default agent is refused (`FailedPrecondition default_agent`), then `status` becomes `archived` and `archived_at` is stamped. Archiving an already archived agent is a no-op that returns it. Definitions, history and the handle claim are kept, so the handle can never be reclaimed.

An archived agent stops receiving work: the `Agents` runtime view (`GetAgent`, `ResolveHandle`, `GetDefaultAgent`, `ListAgents`) and `AgentAdmin.GetAgent`/`ListAgents`/`ResolveHandle` treat it as NotFound / leave it out, unless the request sets `include_archived` (`GetAgent`, `ListAgents`), and `ListTriggerSources` only returns `active` agents, so its routines stop firing.

`UnarchiveAgent(user_id, agent_id, expected_version)` (issue #344, platform-api only) reverses it: the row is locked, an agent that is not archived is returned unchanged (idempotent), otherwise `expected_version` must equal the active definition version (`Aborted version_conflict`), then `status` becomes `active` and `archived_at` is cleared. An unknown agent or one owned by another user is `NotFound` (tenant isolation). The agent is routable and listed again, and its routines fire again.

`SetDefaultAgent(user_id, agent_id)` (platform-api only) makes an active agent owned by the user their default (`registry."user".default_agent_id`). The user row is locked `FOR UPDATE` (`ArchiveAgent` locks it too, so the two cannot interleave and leave an archived default). The agent that is already the default is returned unchanged (idempotent). An unknown agent or one owned by another user is `NotFound`; an archived agent is `FailedPrecondition not_active`. Once another agent is the default, the old default can be archived.

### Permanently deleting an archived agent

`PurgeAgent(user_id, agent_id, event_id)` (issue #297, platform-api only) hard-deletes an agent that is already archived by calling `registry.purge_agent` (migration 0051, `SECURITY DEFINER`, owned by `registry_owner`, tenant-checked through `app.user_id`). One transaction removes the registry row, its definitions (the immutability trigger allows this delete only inside the purge), the handle claim (so the handle can be claimed again), deployments, evals, notification prefs and the agent's own agent requests (`created_agent_id` on other requests is set to NULL), then appends an `agent.deleted` system event whose id is `event_id`. An unknown agent, one owned by another user and one already purged are `NotFound`; an agent that is not archived is `FailedPrecondition not_archived`. The registry does not own routines, memories, room membership or tasks: platform-api removes the first three before calling it, and agent-runtime cancels the agent's running task workflows when it sees the `agent.deleted` event. Earlier events, history turns and agent messages about the agent are retained as the append-only audit trail.

## ChannelLinks RPCs and allowed callers

Link codes are 8 Crockford base32 characters, stored as SHA-256, valid 10 minutes, single use, at most 5 open per (kind, external_user_id). Kinds: slack, teams, email, sms.

| RPC                            | Allowed callers             |
| ------------------------------ | --------------------------- |
| ResolveChannelSender           | channel-gateway             |
| CreateLinkCode                 | channel-gateway             |
| CheckDestination               | channel-gateway             |
| PreviewLinkCode                | platform-api                |
| ConfirmLinkCode                | platform-api                |
| ListChannelIdentities          | platform-api                |
| UnlinkChannelIdentity          | platform-api                |
| SetDefaultNotificationIdentity | platform-api                |
| SetAgentNotificationPrefs      | platform-api                |
| GetAgentNotificationPrefs      | platform-api, agent-runtime |
| GetNotificationRoute           | agent-runtime               |
