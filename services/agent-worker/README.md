# agent-worker

`@magnet/agent-worker` is the Agent Instances & Ephemeral Workers component: untrusted TypeScript running as Temporal activity workers that execute each user-defined agent's steps (see the Agent Instances & Ephemeral Workers section of `docs/architecture/overview.md`). Commands: `pnpm --filter @magnet/agent-worker dev | test | lint | typecheck | build | start`.

## Activity contract

`runAgentStep(RunAgentStepInput) -> { replyEventId }` on task queue `agent-worker` (activities only, no workflows). It calls the Model Gateway (`Generate`), then in one user-scoped transaction appends the user and agent `history.interaction_turn` rows plus `step.model_call` (summary only, no text) and `agent.reply` events to `event_log.event`. No Policy Guard call: a plain model call is not an action. Model errors propagate unchanged so Temporal retries them.

## Idempotency

`interaction_turn` is unique on `(task_id, role)`. A retry after a committed run inserts nothing and returns the existing agent turn id. The agent turn id equals the `agent.reply` event id (the worker role cannot SELECT from `event_log.event`).

## Trust

Events are written with source `agent-worker` and trust `untrusted`; the database policy rejects any other trust for this role.

## Config

`PORT` (4040), `LOG_LEVEL`, `TEMPORAL_ADDRESS` (`localhost:7233`), `TEMPORAL_NAMESPACE` (`default`), `DATABASE_URL` (role `magnet_agent_worker`), `MODEL_GATEWAY_URL`. The last two are required when `NODE_ENV=production`; if unset in dev the service serves `/healthz` only.
