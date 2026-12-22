import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';

const TASK_ALIVE_CHANNEL = 'task_alive';
const USER_REQUESTER = 'user';
const TASK_CREATED_EVENT = 'task.created';

const UNFINISHED_STATUSES = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
] as const;

export const UNFINISHED_LIST = UNFINISHED_STATUSES.map((s) => `'${s}'`).join(', ');

const SELECT_MUST_WAIT = `SELECT EXISTS (
  SELECT 1
    FROM runtime.task t
    JOIN event_log.event te ON te.task_id = t.id AND te.type = '${TASK_CREATED_EVENT}'
    JOIN runtime.task e ON e.owner_agent_id = t.owner_agent_id AND e.id < t.id
     AND e.status IN (${UNFINISHED_LIST})
     AND (e.requested_by = '${USER_REQUESTER}' OR e.requested_by LIKE 'agent:%')
     AND e.routine_id IS NULL AND e.parent_task_id IS NULL AND e.mode <> 'proactive'
    JOIN event_log.event ee ON ee.task_id = e.id AND ee.type = '${TASK_CREATED_EVENT}'
     AND ee.payload->>'threadId' = te.payload->>'threadId'
     AND ee.payload->>'side' IS DISTINCT FROM 'true'
   WHERE t.id = $1
     AND (t.requested_by = '${USER_REQUESTER}' OR t.requested_by LIKE 'agent:%')
     AND t.routine_id IS NULL AND t.parent_task_id IS NULL AND t.mode <> 'proactive'
     AND te.payload->>'side' IS DISTINCT FROM 'true'
) AS must_wait`;

const SEND_TASK_ALIVE = `SELECT pg_notify('${TASK_ALIVE_CHANNEL}', $1)`;

export interface ThreadTurnDeps {
  pool: pg.Pool;
  logger?: CapLogger;
}

export interface ThreadTurnActivities {
  mustWaitForTurn(input: { userId: string; taskId: string }): Promise<boolean>;
}

async function pingTaskAlive(
  deps: ThreadTurnDeps,
  { userId, taskId }: { userId: string; taskId: string },
  queued: boolean,
): Promise<void> {
  try {
    const notice = { user_id: userId, task_id: taskId };
    const payload = JSON.stringify(queued ? { ...notice, queued: true } : notice);
    await deps.pool.query(SEND_TASK_ALIVE, [payload]);
  } catch (err) {
    deps.logger?.warn(
      {
        event: 'task_alive.ping_failed',
        taskId,
        error: err instanceof Error ? err.message : String(err),
      },
      'task liveness ping failed; continuing',
    );
  }
}

export function threadTurnActivities(deps: ThreadTurnDeps): ThreadTurnActivities {
  return {
    async mustWaitForTurn(input) {
      const res = await withUserContext(deps.pool, input.userId, (c) =>
        c.query<{ must_wait: boolean }>(SELECT_MUST_WAIT, [input.taskId]),
      ).catch(async (err: unknown) => {
        await pingTaskAlive(deps, input, false);
        throw err;
      });
      const mustWait = res.rows[0]?.must_wait === true;
      await pingTaskAlive(deps, input, mustWait);
      return mustWait;
    },
  };
}
