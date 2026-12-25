<!-- generated:start group:agent-execution-plane -->
# Logical Group: Untrusted Execution
- **Identifier**: `agent-execution-plane`
- **Members**: 2

> A logical grouping of components (deployment boundary, bounded context, or scope marker). Groups have no connections of their own.

## Member Components

- **Agent Execution** (`agent-worker`)
- **Agent VMs** (`computer-runtime`)

*No specific widgets have been placed in this group yet. Define guidelines, stack tech, or schemas in the workspace.*
<!-- generated:end group:agent-execution-plane -->

## Rationale

Four services that run or carry agent work, so their inputs and outputs are treated as untrusted:

- **Agent Execution:** `services/agent-worker`, `services/connector-runner` (TypeScript)
- **Agent VMs:** `services/computer-runtime`, `services/vm-daemon` (Rust; the daemon runs inside the VM)

## Notes

_TODO (agent-owned): operational notes for this grouping._
