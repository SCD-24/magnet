# agent-registry

`@magnet/agent-registry` owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval turns an agent request into an agent (users may also create agents directly via CreateAgent). Risky definition changes (tools, tool versions, actions, model) deploy only after a passing eval or an explicit acknowledgement; a failed eval always blocks; instruction-only changes deploy freely. Rollback re-pins the previous version (see the Agent Registry section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4060, plus gRPC (port 4101) `Principals`, `UserDirectory` (`EnsureUser` creates/links a user from an OIDC issuer+subject with a sanitised `[a-z0-9-]` username; `ResolveUser` returns NotFound when unknown), `Agents` (`ListAgents` paginated by handle, default 50, max 100; `GetAgent`, `ResolveHandle`, `GetDefaultAgent` return the agent with `instructions`/`model_class` from its active definition; all RLS-scoped per user) and `AgentAdmin` (below) when `DATABASE_URL` is set.

A new user's first agent (the Assistant) is created by platform-api on their first `GET /v1/me` through `AgentAdmin.CreateAgent`, using the same default instructions and spec as this seed (`@magnet/api-contract` `buildDefaultAgentSpec`), so seeding is only needed for extra dev agents. Seed a dev agent for a user who has logged in once (needs `DATABASE_URL` for a role that may `SET ROLE registry_owner`, e.g. the migrator): `pnpm --filter @magnet/agent-registry seed:agent --username <u> --suffix <s> [--instructions <text>]` creates handle `<u>-<s>` and sets it as default agent if none is set.

Commands: `pnpm --filter @magnet/agent-registry dev | test | lint | typecheck | build | start`.

## AgentAdmin RPCs and allowed callers

Callers are enforced by SPIFFE identity (`requireCaller`, `spiffe://magnet.local/<service>`); `user_id` is the acting user.

Handles match `^@[a-z0-9](?:[a-z0-9-]{1,37}[a-z0-9])$` (lowercased) and are unique across active handles and unexpired reservations.

| RPC                     | Allowed callers                             |
| ----------------------- | ------------------------------------------- |
| CreateAgent             | platform-api                                |
| GetAgent                | platform-api                                |
| ListAgents              | platform-api                                |
| RenameHandle            | platform-api                                |
| ResolveHandle           | channel-gateway, platform-api               |
| CreateDefinitionVersion | platform-api                                |
| GetDefinition           | platform-api, agent-runtime, task-scheduler |
| DeployDefinition        | platform-api                                |
| RollbackDeployment      | platform-api                                |
| SetAgentModel           | platform-api                                |
| SetAgentTools           | platform-api                                |
| UpdateAgentProfile      | platform-api                                |
| RecordEvalResult        | evals-analytics                             |
| CreateAgentRequest      | policy-guard                                |
| ListAgentRequests       | platform-api                                |
| ApproveAgentRequest     | platform-api                                |
| RejectAgentRequest      | platform-api                                |
| ListTriggerSources      | task-scheduler                              |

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
