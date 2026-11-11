<!-- generated:start edge:policy-engine→identity-provider -->
# Interaction: Policy Guard → Platform Infrastructure

- **Participants:** `policy-engine` → `identity-provider`
- **Transport:** `Temporal client (signal approval resolved; start guard-approved delegation / handoff child workflow)`
<!-- generated:end edge:policy-engine→identity-provider -->

## Contract

This replaces the former bus envelope (NATS was dropped). It covers DELEGATE and HANDOFF; MESSAGE and BROADCAST are guard-appended Event Log rows and are not covered here.

### Calls

The guard calls the Temporal WorkflowService gRPC API directly (`StartWorkflowExecution`, `SignalWorkflowExecution`) because there is no stable Rust SDK; payloads are json/plain.

- The guard starts a top-level workflow `task-<child_task_id>` with a WorkflowIdReusePolicy that rejects duplicates, linked by `parent_task_id`. It is not a true Temporal child because an external client cannot start a child workflow.
- Signals: `approvalResolved` (guard → task workflow, see [platform-api--policy-engine.md](platform-api--policy-engine.md)) and `childTaskUpdate` (child → parent).

### Start input (signed by the guard)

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

- The workflow verifies the signature before creating the task row.
- The guard checks `can_delegate_to` and `accepts_tasks_from`, same `user_id`, depth and hop caps, and team budget.
- The target runs under its own grants only.
- A duplicate start is rejected by the reuse policy.

## Auth

- The guard connects to the Temporal frontend as a gRPC client with its own workload identity.
- The start input is signed by the guard; the workflow refuses unsigned or invalid input, so only the guard can create delegated or handed-off tasks.

## Flow

### Delegation

1. The worker proposes DELEGATE; the guard runs the checks and records an ALLOW policy_decision.
2. The guard signs the start input and calls `StartWorkflowExecution` for `task-<child_task_id>`.
3. The workflow verifies the signature, creates the task row linked by `parent_task_id`, and runs under the target's grants.
4. The child signals `childTaskUpdate` to the parent.

### Handoff

1. Same checks and signed start, plus a checkpoint ref.
2. The child resumes from the checkpoint.
3. The parent ends `done` with outcome `handed_off`.

### Approval signal

After `DecideApproval` the guard calls `SignalWorkflowExecution` with `approvalResolved`.

## Code

No source exists yet. All entry points below are **planned**.

- (planned) `services/policy-guard/src/delegation/` – checks, start-input signing, WorkflowService calls.
- (planned) `proto/guard/v1/*.proto` – signed start-input message.
- Workflow side (signature verification, childTaskUpdate): not yet assigned.
