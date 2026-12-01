<!-- generated:start edge:computer-runtime→operational-store -->
# Interaction: Agent VMs → Postgres

- **Participants:** `computer-runtime` → `operational-store`
- **Transport:** `SQL (computer schema: vm, desktop, approved_package, package_offer, user_package_settings, vm_program_owner, vm_program, program_keep_awake, agent_wake); read of runtime.task and registry.agent status via SECURITY DEFINER computer.task_source_attachments, computer.agent_has_unfinished_task, computer.agent_programs_should_stop and computer.task_is_cancelled only; cross-tenant pending-wake sweep via SECURITY DEFINER computer.list_pending_wakes · event_log: SQL append (computer.state_changed, computer.deleted, computer.package_offer_opened, computer.packages_reinstalled, computer.packages_reinstall_failed, computer.keep_awake_check_due, computer.keep_awake_auto_renewed, computer.wake_fired, computer.programs_restored, tool.outcome; shared_file.* audit events with source agent:*; role-restricted, RLS-restricted); SQL read of message.received attachments via SECURITY DEFINER computer.task_source_attachments only`
<!-- generated:end edge:computer-runtime→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
