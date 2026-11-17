import type { PrepareSubAgentInput, SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { Parent } from './sub-agent-types.js';

const NOT_OWN_TASK = 'plan_task: a sub-agent can only pass on its own plan task';

const NO_SUCH_TASK = 'plan_task: no such task in an open plan of this agent';

const SELECT_OPEN_TASK = `SELECT 1 FROM runtime.plan p JOIN runtime.plan_task t ON t.plan_id = p.id
  WHERE p.id = $1 AND t.id = $2 AND p.agent_id = $3 AND p.status = 'open'
    AND t.status IN ('open', 'started')`;

/**
 * Why the spawn's plan task is refused; undefined when the call names none or names a task that
 * is open or started in an open plan of the spawning agent. A parent that is itself a sub-agent
 * may pass on only its own plan task. Row-level security keeps the read to the user.
 * @param c - a client inside the user's withUserContext.
 * @param input - the prepare input (the spawning agent).
 * @param call - the validated spawn input.
 * @param parent - the spawning task and its sub-agent row, if any.
 * @returns the refusal text, or undefined.
 */
export async function planTaskRefusal(
  c: pg.PoolClient,
  input: PrepareSubAgentInput,
  call: SpawnToolInput,
  parent: Parent,
): Promise<string | undefined> {
  const ref = call.plan_task;
  if (ref === undefined) return undefined;
  const sub = parent.sub;
  if (sub !== undefined && (sub.planId !== ref.plan || sub.planTaskId !== ref.task)) {
    return NOT_OWN_TASK;
  }
  const res = await c.query(SELECT_OPEN_TASK, [ref.plan, ref.task, input.parentAgentId]);
  return res.rows.length > 0 ? undefined : NO_SUCH_TASK;
}
