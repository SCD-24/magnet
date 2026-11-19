<!-- generated:start edge:agent-orchestrator→computer-runtime -->
# Interaction: Agent Control → Agent VMs

- **Participants:** `agent-orchestrator` → `computer-runtime`
- **Transport:** `gRPC mTLS (GetComputerSettings: agent placement for the run context; PrepareSubAgentWorkspace, FinishSubAgentWorkspace: a sub-agent's own working folder in the agent's VM, a git worktree on its own branch or a plain folder, made after the Guard allowed the spawn and removed when it ends unchanged)`
<!-- generated:end edge:agent-orchestrator→computer-runtime -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
