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
- (planned) `services/policy-guard/src` – caller.
- (planned) agent-registry – `Principals` server implementation.
