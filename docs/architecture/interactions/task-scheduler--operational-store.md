<!-- generated:start edge:task-scheduler→operational-store -->
# Interaction: Task Scheduler → Postgres

- **Participants:** `task-scheduler` → `operational-store`
- **Transport:** `SQL (triggers; INSERT runtime.task on fire) · event_log: SQL subscribe (webhook events) / append (trigger.fired, task.created)`
<!-- generated:end edge:task-scheduler→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
