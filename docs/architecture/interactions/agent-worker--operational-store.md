<!-- generated:start edge:agent-worker→operational-store -->
# Interaction: Agent Instances & Ephemeral Workers → Operational State

- **Participants:** `agent-worker` → `operational-store`
- **Transport:** `SQL (checkpoints; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only)`
<!-- generated:end edge:agent-worker→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
