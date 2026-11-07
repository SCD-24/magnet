<!-- generated:start edge:memory-engine→operational-store -->
# Interaction: Memory & Context Engine → Postgres

- **Participants:** `memory-engine` → `operational-store`
- **Transport:** `SQL (brain schema: lessons, evidence, served, thresholds, links; brain_writer) · event_log: SQL read (tool.outcome, task.completed, task.failed, approval.decided, computer.control_changed, task.feedback; memory_engine_reader); SQL append (brain.lesson_served only; role-restricted) · Interaction History: SQL (read) · Identity & Memory: SQL`
<!-- generated:end edge:memory-engine→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
