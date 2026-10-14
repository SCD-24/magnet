<!-- generated:start edge:policy-engine→connector-runner -->
# Interaction: Policy Guard → Connector Runner

- **Participants:** `policy-engine` → `connector-runner`
- **Transport:** `gRPC (authorized action + Execution Token)`
<!-- generated:end edge:policy-engine→connector-runner -->

## Contract

Service `guard.v1.Executor` (`proto/guard/v1/executor.proto`), hosted by connector-runner:

```proto
rpc Execute(ExecuteRequest) returns (ExecuteResponse);
```

- `ExecuteRequest{decision_id, request_id, task_id, agent_id, user_id, tool_ref, arguments (JCS bytes), destination, credential_handle, execution_token}`.
- `ExecuteResponse{result, status}`; `result` is **untrusted** and must be treated as data.
- The runner sends outbound traffic through the egress proxy with the token (see [policy-engine--egress-proxy.md](policy-engine--egress-proxy.md)).
- The token is never logged.

## Auth

- mTLS; only `spiffe://magnet.local/policy-guard` may call `Execute`.

## Flow

1. After ALLOW the guard mints the execution token and calls `Execute`.
2. The runner performs the action via the egress proxy.
3. The guard returns the result to the caller tagged untrusted.

## Code

- `proto/guard/v1/executor.proto` – service and messages.
- (planned) `services/policy-guard/src` – caller.
- (planned) connector-runner – `Executor` server implementation.
