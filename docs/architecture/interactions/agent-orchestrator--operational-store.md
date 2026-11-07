<!-- generated:start edge:agent-orchestrator→operational-store -->
# Interaction: Agent Runtime & Scheduler → Postgres

- **Participants:** `agent-orchestrator` → `operational-store`
- **Transport:** `SQL (tasks, checkpoints, leases, insert-only agent_message; scheduling triggers, INSERT runtime.task on fire; no write to approvals, grants or rules) · event_log: Subscribe / append (task.* system events, trigger.fired, webhook event subscribe; untrusted agent.message events, RLS-restricted)`
<!-- generated:end edge:agent-orchestrator→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
