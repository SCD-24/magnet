<!-- generated:start edge:agent-orchestrator→policy-engine -->
# Interaction: Agent Control → Policy Guard

- **Participants:** `agent-orchestrator` → `policy-engine`
- **Transport:** `gRPC (action requests, approval resolution; IntrospectMcpServer for MCP tools/list)`
<!-- generated:end edge:agent-orchestrator→policy-engine -->

## Contract

For computer actions, Policy Guard **only decides**: allow, deny or approval. **It never calls computer-runtime or the VM.** After an allow, agent-worker asks computer-runtime to execute the action (`ExecuteComputerAction` / `ExecuteFileAction`, see `agent-worker--computer-runtime.md`), and computer-runtime is the only caller of the in-VM daemon (`computer-runtime--vm-daemon.md`). This matches how the runtime performs storage writes elsewhere only after guard approval.

- For a `computer@…` tool (`COMPUTER_TOOL_PREFIX` in `services/policy-guard/src/eval/mod.rs`), Decide reads the agent's control lock. It blocks at the hard stage with `control_held_by_user` while the lock is `user` or `handoff_pending` (`services/policy-guard/src/eval/hard.rs`). The user is not asked.
- Grants, risk and approval stages run as for any other tool.
- **Built:** the execute-after-allow call. agent-worker calls `ExecuteComputerAction` (or `ExecuteFileAction`), and computer-runtime verifies the Execution Token, then claims the decision before acting. The VM daemon verifies the token again.

In code, the proposal is sent from the task's activities in agent-worker (the `agent-worker → policy-engine` edge). This edge is the runtime's side of the same decision.

## Auth

mTLS with SPIFFE ids. The guard reads `computer.control_lock` in a transaction scoped to the task's `app.user_id`, so RLS applies.

## Flow

1. The runtime proposes a `computer@…` action.
2. Policy Guard decides:
   - **Deny:** the action is not executed. With `control_held_by_user`, the task workflow waits for `computer.control_released` (`services/agent-runtime/src/workflows/control-wait.ts`).
   - **Approval:** the action waits for the user's decision.
   - **Allow:** agent-worker calls computer-runtime to execute.
   computer-runtime verifies the Execution Token, then claims the decision before it acts (what the claim checks: `policy-engine--computer-runtime.md`).
3. As a second check, computer-runtime pushes every lock change to the daemon with `SetControl`, and the daemon refuses `AgentInput` while the user holds the lock.

## Code

- `services/policy-guard/src/api/decide.rs`
- `services/policy-guard/src/store/control.rs`
- `services/policy-guard/src/eval/hard.rs`
- `services/agent-runtime/src/workflows/control-wait.ts`
- Design: `docs/architecture/agent-computer.md` §8–§9.
