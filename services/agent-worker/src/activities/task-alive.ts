import type { AliveStatus, RunAgentStepInput } from '@magnet/runtime-contracts';
import type { ActivityDeps } from './step.js';

const NOTIFY_TASK_ALIVE = "SELECT pg_notify('task_alive', $1)";
export const TASK_ALIVE_INTERVAL_MS = 20_000;
export const SLOW_MODEL_CALL_MS = 60_000;

export interface AliveState {
  retry?: AliveStatus;
  callStartedAt?: number;
}

export function aliveStatusOf(state: AliveState, now: number): AliveStatus | undefined {
  if (state.retry !== undefined) return state.retry;
  if (state.callStartedAt === undefined) return undefined;
  const waitingMs = Math.max(0, now - state.callStartedAt);
  return waitingMs > SLOW_MODEL_CALL_MS ? { kind: 'slow', waitingMs } : undefined;
}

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
