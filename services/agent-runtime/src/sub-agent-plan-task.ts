import type { PrepareSubAgentInput, SpawnToolInput } from '@magnet/runtime-contracts';
import type pg from 'pg';
import type { Parent } from './sub-agent-types.js';

const NOT_OWN_TASK = 'plan_task: a sub-agent can only pass on its own plan task';

const NO_SUCH_TASK = 'plan_task: no such task in an open plan of this agent';

const SELECT_OPEN_TASK = `SELECT 1 FROM runtime.plan p JOIN runtime.plan_task t ON t.plan_id = p.id
  WHERE p.id = $1 AND t.id = $2 AND p.agent_id = $3 AND p.status = 'open'
    AND t.status IN ('open', 'started')`;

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
