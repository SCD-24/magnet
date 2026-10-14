# agent-runtime

`@magnet/agent-runtime` is the Agent Runtime component (canvas id `agent-orchestrator`): trusted TypeScript workflow code, its own deployment unit on Temporal, running one durable workflow per task where every model turn and tool call is a checkpointed activity with an idempotency key. It routes unaddressed goals to the user's default agent, creates linked tasks per mentioned agent, holds resource leases, compacts transcripts and issues task-scoped presigned artifact URLs; it cannot write approvals, grants or rules (see the Agent Runtime section of `docs/architecture/overview.md`). Serves `GET /healthz` on port 4030.

## Message path

- **Subscriber** (`src/subscriber.ts`): LISTENs on `event_log` (dedicated connection, capped exponential reconnect) and drains `message.received` events with `trust='user'` after the `message-router` cursor in `runtime.subscription_cursor`. Drains are serialized and coalesced. Targets: `targetAgentId`, else `mentions` (unknown skipped), else the user's default agent. Per target it inserts a `runtime.task` (`ON CONFLICT (source_event_id, owner_agent_id) DO NOTHING`), emits `task.created`, and starts `taskWorkflow` (already-started is ignored; reprocessing re-attempts the start so a crash between insert and start heals).
- **Workflow** (`src/workflows/task-workflow.ts`): deterministic. `setTaskStatus running` → `buildContext` → `runAgentStep` (agent-worker queue) → `setTaskStatus done` → `task.completed`. On error: `setTaskStatus failed` + `task.failed`, then rethrow.
- **Activities** (`src/activities.ts`, queue `agent-runtime`): `setTaskStatus`, `buildContext` (memory-engine + registry), `appendTaskEvent` (only `task.*`, trust `system`).

## Configuration

`PORT`, `LOG_LEVEL`, `TEMPORAL_ADDRESS` (default `localhost:7233`), `TEMPORAL_NAMESPACE` (default `default`), `DATABASE_URL` (role `magnet_runtime`), `REGISTRY_URL`, `MEMORY_ENGINE_URL`. The last three are optional in dev/test (health server only when any is unset) and required when `NODE_ENV=production`. Commands: `pnpm --filter @magnet/agent-runtime dev | test | lint | typecheck | build | start`.
