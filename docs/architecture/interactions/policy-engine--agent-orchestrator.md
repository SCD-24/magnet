<!-- generated:start edge:policy-engine→agent-orchestrator -->
# Interaction: Policy Guard → Agent Control

- **Participants:** `policy-engine` → `agent-orchestrator`
- **Transport:** `gRPC (grants & principals; tool risk classes; paused / reconnect-needed tools blocked) · ToolRiskInfo carries a listed connector tool's pull-request role, argument map, head probe and code web host; ListCodeHosts · ListCodeHosts answers the egress questions of a gated agent (cached five minutes)`
<!-- generated:end edge:policy-engine→agent-orchestrator -->

## Contract

Service `guard.v1.Principals` (`proto/guard/v1/principals.proto`), hosted by agent-registry:

```proto
rpc GetAgentPrincipal(GetAgentPrincipalRequest) returns (AgentPrincipal);
rpc ListGrants(ListGrantsRequest) returns (ListGrantsResponse);
```

- `GetAgentPrincipal(user_id, agent_id)` → `{agent_id, user_id, status, active_definition_version}`.
- `ListGrants(user_id, agent_id)` → repeated `Grant{tool_id, mode (ALLOW | APPROVE | DENY), limits_json}`.
- Fail closed: if the registry is unavailable or returns no principal, the guard answers BLOCK. It never falls back to cached or default grants.
- Changes are additive only within `guard.v1`.

The guard calls two more services on this edge:

- `guard.v1.ToolRisk` (`proto/guard/v1/tool_risk.proto`), hosted by tool-mcp-registry: `GetToolRisk`, `GetToolRisks` and `ListCodeHosts`. The contract of `GetToolRisk` is in [policy-engine--tool-mcp-registry.md](policy-engine--tool-mcp-registry.md).
- `platform.v1.UserDirectory`, hosted by agent-registry (`USER_DIRECTORY_URL`): `ResolveUser` (issuer and subject to user id and status) and `GetAccountStatus`.

## Auth

- mTLS. The caller identity is `spiffe://magnet.local/policy-guard`; the registry accepts only that identity on these RPCs.

## Flow

1. The guard resolves `user_id` from the task (see [policy-engine--operational-store.md](policy-engine--operational-store.md)).
2. It calls `GetAgentPrincipal` and checks `status` and `active_definition_version` against the request.
3. It calls `ListGrants` and evaluates the grant mode for the tool.
4. Any error or timeout produces BLOCK.

## Code

- `proto/guard/v1/principals.proto` – service and messages.
- `crates/guard-proto` / `packages/guard-proto` – generated Rust and TS bindings.
- `services/policy-guard/src/clients/grpc.rs` – caller (`PRINCIPALS_URL`, `TOOL_RISK_URL`, `USER_DIRECTORY_URL`).
- `services/agent-registry/src/principals.ts` – `Principals` server implementation; `services/agent-registry/src/users.ts` – `UserDirectory`.
- `services/tool-mcp-registry/src/tool-risk.ts` – `ToolRisk` server implementation.
