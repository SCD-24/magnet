<!-- generated:start edge:policy-engine→agent-worker -->
# Interaction: Policy Guard → Agent Execution

- **Participants:** `policy-engine` → `agent-worker`
- **Transport:** `gRPC (authorized action + Execution Token to Connector Runner) · before a pull request of a gated branch is opened or merged the Guard dispatches the catalogue's read probe with its own execution token and compares the head commit`
<!-- generated:end edge:policy-engine→agent-worker -->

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
- `services/policy-guard/src/clients/grpc.rs` – caller (`EXECUTOR_URL`).
- `services/connector-runner/src/executor.ts` – `Executor` server implementation.
