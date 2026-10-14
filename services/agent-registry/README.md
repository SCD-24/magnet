# agent-registry

`@magnet/agent-registry` owns user-defined agents: JSON-Schema-validated, immutable versioned definitions; immutable ULID agent IDs; globally unique @owner-handle handles (renameable, old handle reserved and redirecting for 30 days); templates; SPIFFE workload identities; and agent_request approvals - only a user's approval turns an agent request into an agent (users may also create agents directly via CreateAgent). Risky definition changes (tools, tool versions, actions, model) deploy only after a passing eval or an explicit acknowledgement; a failed eval always blocks; instruction-only changes deploy freely. Rollback re-pins the previous version (see the Agent Registry section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4060 and, with `DATABASE_URL`, gRPC `Principals` and `AgentAdmin`. Commands: `pnpm --filter @magnet/agent-registry dev | test | lint | typecheck | build | start`.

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
| RecordEvalResult        | evals-analytics                             |
| CreateAgentRequest      | policy-guard                                |
| ListAgentRequests       | platform-api                                |
| ApproveAgentRequest     | platform-api                                |
| RejectAgentRequest      | platform-api                                |
