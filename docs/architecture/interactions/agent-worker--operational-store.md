<!-- generated:start edge:agent-worker→operational-store -->
# Interaction: Agent Execution → Postgres

- **Participants:** `agent-worker` → `operational-store`
- **Transport:** `SQL (checkpoints; read runtime.task id/status under a per-task end lock before the final write; read and insert runtime.user_secret pending requests via agent_worker_secrets, metadata only; read runtime.user_skills and runtime.skill_setting and file pending skill proposals only through the runtime.file_skill_proposal function (cap 3 pending per agent; while NATIVE_DEVELOPMENT is off, pending proposals of the hidden skill keys are left out of that count for a filing of any other key, and a filing of a hidden key counts all of them, so at most 6 pending in all; migration 0256) via agent_worker_skills; create, read and change development plans only through the runtime.plan_* functions via agent_worker_plan, which has no table access; read runtime.room / runtime.room_member and execute registry.room_author_handles via agent_worker_rooms, read-only) · event_log: SQL append (step events, tool.outcome, tool.started and room posts as agent.reply; role-restricted); execute event_log.room_post_count (per-task post cap count) · Interaction History: SQL · NOTIFY task_alive (liveness ping {user_id, task_id} every 20 s while a step runs; no row written) · plan verify, plan checks and plan ship without a result file a run through runtime.plan_verify_request, runtime.plan_checks_request and runtime.plan_gate_request (agent_worker_plan; no table access) · plan show also reads the user's development settings for the task's agent through runtime.plan_context (agent_worker_plan; read only) · thread summarising: reads the runtime.thread_state summary and fork columns and executes registry.agent_pinned_model`
<!-- generated:end edge:agent-worker→operational-store -->

## Contract

_TODO (agent-owned): request/response shapes and invariants._

## Auth

_TODO (agent-owned): how this interaction is authenticated._

## Flow

_TODO (agent-owned): the sequence of the interaction._

## Code

_TODO (agent-owned): entry points on both sides._
