<!-- generated:start edge:policy-engine→tool-mcp-registry -->
# Interaction: Policy Guard → Tool & MCP Registry

- **Participants:** `policy-engine` → `tool-mcp-registry`
- **Transport:** `gRPC (risk classes)`
<!-- generated:end edge:policy-engine→tool-mcp-registry -->

## Contract

Service `guard.v1.ToolRisk` (`proto/guard/v1/tool_risk.proto`), hosted by the tool registry:

```proto
rpc GetToolRisk(GetToolRiskRequest) returns (ToolRiskInfo);
```

- Request `{user_id, tool_ref}`; `tool_ref` format is `<tool_id>@<version>:<action>`.
- Response `{tool_id, version, action, risk_class (READ | WRITE_REVERSIBLE | WRITE_IRREVERSIBLE | SPEND), allowed_domains}`.
- An unknown `tool_ref` is answered with gRPC `NOT_FOUND`.
- Fail closed: `NOT_FOUND`, error or timeout → BLOCK.

## Auth

- mTLS; the caller is `spiffe://magnet.local/policy-guard`.

## Flow

1. For a TOOL_CALL the guard calls `GetToolRisk` with the request's `tool_ref`.
2. `risk_class` feeds the rule/mode evaluation; `allowed_domains` constrains `destination`.
3. Registry unavailable or tool unknown → BLOCK.

## Code

- `proto/guard/v1/tool_risk.proto` – service and messages.
- (planned) `services/policy-guard/src` – caller.
- (planned) tool registry – `ToolRisk` server implementation.
