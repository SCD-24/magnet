/** Liveness pings of a running step attempt (Postgres NOTIFY on task_alive; no event-log row). */
import type { AliveStatus, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { ActivityDeps } from './step.js';

/** Notifies the task_alive channel ($1: JSON user_id, task_id and optional status); no event-log row is written. */
const NOTIFY_TASK_ALIVE = "SELECT pg_notify('task_alive', $1)";
/** Gap between liveness pings, well under the browser's 60 s stalled limit. */
export const TASK_ALIVE_INTERVAL_MS = 20_000;
/** A model call that has run longer than this is pinged as `slow`. */
export const SLOW_MODEL_CALL_MS = 60_000;

/**
 * What the running step attempt pings about itself: `retry`, the `retrying` status of a retried
 * attempt until its first model call answers, and `callStartedAt` (the step's clock) while a model
 * call is in flight.
 */
export interface AliveState {
  retry?: AliveStatus;
  callStartedAt?: number;
}

/**
 * The status a ping carries: the retry status while there is one, else `slow` once the model call
 * in flight has run longer than SLOW_MODEL_CALL_MS, else none.
 * @param state - the attempt's alive state.
 * @param now - the step's clock reading.
 * @returns the status, or undefined.
 */
export function aliveStatusOf(state: AliveState, now: number): AliveStatus | undefined {
  if (state.retry !== undefined) return state.retry;
  if (state.callStartedAt === undefined) return undefined;
  const waitingMs = Math.max(0, now - state.callStartedAt);
  return waitingMs > SLOW_MODEL_CALL_MS ? { kind: 'slow', waitingMs } : undefined;
}

/**
 * Send one liveness ping for the step's task as a Postgres NOTIFY, with `status` when given. A
 * failure is logged at warn, never thrown: liveness must not fail or slow a step.
 */
export async function sendTaskAlive(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  status?: AliveStatus,
): Promise<void> {
  const { userId, taskId } = input;
  const payload = { user_id: userId, task_id: taskId, ...(status === undefined ? {} : { status }) };
  try {
    await deps.pool.query(NOTIFY_TASK_ALIVE, [JSON.stringify(payload)]);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.logger?.warn({ taskId, error: message }, 'task_alive.send_failed');
  }
}

/**
 * Ping now and every TASK_ALIVE_INTERVAL_MS until the returned function is called; each ping
 * carries the status `state` gives at that moment (see aliveStatusOf).
 */
export function startTaskAlive(
  deps: ActivityDeps,
  input: RunAgentStepInput,
  state: AliveState = {},
): () => void {
  const clock = deps.now ?? Date.now;
  const ping = () => void sendTaskAlive(deps, input, aliveStatusOf(state, clock()));
  ping();
  const timer = setInterval(ping, TASK_ALIVE_INTERVAL_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}

/**
 * Deps whose model calls keep `state` current: `callStartedAt` is set while a call is in flight,
 * and the retry status is dropped once a call answers (the provider is serving again).
 * @param deps - the step's dependencies.
 * @param state - the attempt's alive state.
 * @returns the same deps with the model's generate tracked.
 */
export function trackModelCalls(deps: ActivityDeps, state: AliveState): ActivityDeps {
  const clock = deps.now ?? Date.now;
  const generate: ActivityDeps['model']['generate'] = async (req, options) => {
    state.callStartedAt = clock();
    try {
      const reply = await deps.model.generate(req, options);
      state.retry = undefined;
      return reply;
    } finally {
      state.callStartedAt = undefined;
    }
  };
  return { ...deps, model: { ...deps.model, generate } };
}
