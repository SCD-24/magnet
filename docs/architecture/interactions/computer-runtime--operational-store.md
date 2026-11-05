<!-- generated:start edge:computer-runtime→operational-store -->
# Interaction: Agent VMs → Operational State

- **Participants:** `computer-runtime` → `operational-store`
- **Transport:** `SQL (computer schema: vm, desktop, approved_package, package_offer, vm_program_owner); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task and computer.agent_programs_should_stop only`
<!-- generated:end edge:computer-runtime→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
