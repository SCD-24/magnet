<!-- generated:start edge:agent-orchestrator→computer-runtime -->
# Interaction: Agent Control → Agent VMs

- **Participants:** `agent-orchestrator` → `computer-runtime`
- **Transport:** `gRPC mTLS (GetComputerSettings: agent placement for the run context and the VM's memory for the wave width; PrepareSubAgentWorkspace, FinishSubAgentWorkspace: a sub-agent's own working folder in the agent's VM, a git worktree on its own branch or a plain folder, made after the Guard allowed the spawn and removed when it ends unchanged; MergeSubAgentWorkspaces: merges the branches of a round's plan-task sub-agents into the plan's branch in task order and reports conflicts) · StartVerifyRun, GetVerifyRun, StopVerifyRun, GetRepoFacts: a plan's approved checks run on one commit in a clean tree as the verify user, script resolution without running, and repository facts (head, ancestry, changed files, secret scan); agent-runtime only, no action token · ClearTaskScratch: removes an ended task's ~/scratch/<task_id> folder, queued for a VM that is not running, never wakes a VM; agent-runtime only, no action token`
<!-- generated:end edge:agent-orchestrator→computer-runtime -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
