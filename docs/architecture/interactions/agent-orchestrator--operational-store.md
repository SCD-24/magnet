<!-- generated:start edge:agent-orchestrator→operational-store -->
# Interaction: Agent Control → Postgres

- **Participants:** `agent-orchestrator` → `operational-store`
- **Transport:** `SQL (Agent & Tool Registry: registry and tools schemas, policy grants and registry-default per-action tool rules, tool risk classes; Agent Runtime & Scheduler: tasks, checkpoints, leases, insert-only agent_message, triggers, INSERT runtime.task on fire, with no write to approvals, grants or rules; reads runtime.plan and runtime.plan_task to check the plan task a sub-agent is spawned for, reads runtime.plan_review to build a reviewer's fixed header and marks a review started, refused or ended only through the runtime.plan_review_started / _refused / _ended functions, and removes a deleted agent's plans through runtime.purge_agent_plans) · event_log: subscribe / append (task.* system events, trigger.fired, untrusted agent.message; subscribe computer.wake_fired, which starts the agent's unattended woken task; subscribe computer.programs_restored, which starts the agent's unattended restart-continuation task (requested_by computer-runtime:restart); RLS-restricted) · plan runs: reads runtime.verify_run and the approved checks, writes check results, proposals and run states only through runtime.plan_run_start, plan_verify_finish, plan_checks_finish and plan_run_fail (runtime_service) · gate runs: runtime.plan_gate_finish computes and stores the ship gate from facts agent-runtime read in the VM (runtime_service) · the stored gate of a plan reports the agent's effective require_gate and force_with_lease, read through runtime.dev_settings_for (runtime_service) · development settings of a plan's agent (wave width, rerun of failed checks, check budget and its percent, affected tests) read through runtime.dev_settings_for (runtime_service; read only) · check budgets: reads the recent first-attempt passing durations of a repository's checks that ran their approved full command from runtime.verify_result, joined to runtime.verify_run, runtime.plan and runtime.repo_check (runtime_service; read only) · thread compaction: reads thread.compact_requested, writes the runtime.thread_state summary, appends thread.compacted · room pause holds: appends room.wake_held, records replays in runtime.room_wake_replayed · reads the thread goal from runtime.thread_state`
<!-- generated:end edge:agent-orchestrator→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
