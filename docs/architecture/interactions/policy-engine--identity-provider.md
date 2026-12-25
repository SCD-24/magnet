<!-- generated:start edge:policy-engine→identity-provider -->
# Interaction: Policy Guard → Platform Infrastructure

- **Participants:** `policy-engine` → `identity-provider`
- **Transport:** `Temporal client (SignalWorkflowExecution: approval resolved; the guard starts no workflow)`
<!-- generated:end edge:policy-engine→identity-provider -->

## Contract

This replaces the former bus envelope (NATS was dropped).

**Built:** the guard sends one signal, `approvalResolved`, to the task's workflow. It starts no workflow. A delegated task is started by agent-runtime as a Temporal child workflow after the guard allowed the delegation.

**Planned, not built:** the guard starting the workflow itself with a signed start input, `HANDOFF` between agents, and the `childTaskUpdate` signal. That design is kept below and marked.

### Calls

The guard calls the Temporal WorkflowService gRPC API directly (`SignalWorkflowExecution`) because there is no stable Rust SDK; payloads are json/plain.

- **Planned:** the guard starts a top-level workflow `task-<child_task_id>` with a WorkflowIdReusePolicy that rejects duplicates, linked by `parent_task_id`. It is not a true Temporal child because an external client cannot start a child workflow.
- **Built:** the signal `approvalResolved` (guard → task workflow, see [platform-api--policy-engine.md](platform-api--policy-engine.md)).
- **Planned:** the signal `childTaskUpdate` (child → parent). Today the parent awaits the child workflow's result.

### Start input signed by the guard (planned)

| Field | Notes |
|---|---|
| `child_task_id` | Also forms the workflow id. |
| `user_id` | Same as the parent. |
| `owner_agent_id` | The target agent. |
| `parent_task_id` | Parent task. |
| `requested_by` | `agent:<id>`. |
| `goal` | Goal of the child task. |
| `context_refs` | Refs only. |
| `deadline` | Deadline. |
| `acceptance_criteria` | Acceptance criteria. |
| `mode` | Proactive mode inherited. |
| `delegation_depth` | Parent + 1. |
| `hop_count` | Hop count. |
| `policy_decision_id` | The ALLOW decision that authorized it. |

### Invariants

- **Planned:** the workflow verifies the signature before creating the task row.
- **Built:** the guard checks that the target is another agent of the same user. Outside a room the target must be in `can_delegate_to`; in a room only the lead may delegate, and only to a room member. The delegation depth is capped (`MAX_DELEGATION_DEPTH`, 2). User rules, the task's proactive mode (not a grant mode) and the taint rule apply after that.
- **Planned:** `accepts_tasks_from` and a team budget. Neither is in the code.
- The target runs under its own grants only.
- A duplicate start is rejected by the reuse policy.

## Auth

- The guard connects to the Temporal frontend as a gRPC client with its own workload identity.
- **Planned:** the start input is signed by the guard, and the workflow refuses unsigned or invalid input, so only the guard can create delegated or handed-off tasks.

## Flow

### Delegation (built)

1. The delegation is proposed to the guard as DELEGATE; the guard runs the checks and records its decision. An ask waits for `approvalResolved`.
2. After an allow, the parent's workflow in agent-runtime starts the child workflow with `startChild`. The workflow id comes from the child task id, and a duplicate id is rejected.
3. The parent waits for the child's result. If the parent closes, the child is asked to cancel.

### Delegation started by the guard (planned)

1. As above, up to the ALLOW.
2. The guard signs the start input and calls `StartWorkflowExecution` for `task-<child_task_id>`.
3. The workflow verifies the signature, creates the task row linked by `parent_task_id`, and runs under the target's grants.
4. The child signals `childTaskUpdate` to the parent.

### Handoff (planned)

1. Same checks and signed start, plus a checkpoint ref.
2. The child resumes from the checkpoint.
3. The parent ends `done` with outcome `handed_off`.

### Approval signal (built)

After `DecideApproval` the guard calls `SignalWorkflowExecution` with `approvalResolved`.

## Code

- `services/policy-guard/src/clients/temporal.rs` – the `SignalWorkflowExecution` client.
- `services/policy-guard/src/eval/delegate.rs` – the delegation checks.
- `services/agent-runtime/src/workflows/delegation-wait.ts` – starts the child workflow and waits for it.
- Start-input signing, its verification and `childTaskUpdate` have no code yet.
