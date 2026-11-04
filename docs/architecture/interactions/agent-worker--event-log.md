<!-- generated:start edge:agent-worker→event-log -->
# Interaction: Agent Instances & Ephemeral Workers → Event Log

- **Participants:** `agent-worker` → `event-log`
- **Transport:** `SQL append (step events and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count)`
<!-- generated:end edge:agent-worker→event-log -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
