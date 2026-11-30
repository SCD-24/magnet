<!-- generated:start edge:model-gateway→operational-store -->
# Interaction: Model & Memory Services → Postgres

- **Participants:** `model-gateway` → `operational-store`
- **Transport:** `SQL (brain schema; memory items; the per-user retrieval index in schema memory - chunks, queue, state and the embedding setting - and an agent's pinned documents, written only by the Memory & Context Engine; reads history turns, custom skills and, in schema computer, shared-file rows, agent computer settings and a task's attachments to index and scope them; runtime.retrieval_task_scope to learn which agent a search is for) · event_log: read outcomes / feedback, append brain.lesson_served (role-restricted) · Memory & Context Engine reads runtime.thread_state (summary and fork columns)`
<!-- generated:end edge:model-gateway→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
