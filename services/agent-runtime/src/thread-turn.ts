import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import type { CapLogger } from './agent-message-dropped.js';

const TASK_ALIVE_CHANNEL = 'task_alive';
const USER_REQUESTER = 'user';
const TASK_CREATED_EVENT = 'task.created';

/** Same five statuses as SELECT_OPEN_WORKFLOWS in agent-deleted-subscriber.ts and task_owner_unfinished_idx. */
const UNFINISHED_STATUSES = [
  'queued',
  'running',
  'awaiting_approval',
  'awaiting_control',
  'awaiting_delegations',
] as const;

/**
 * The unfinished statuses as a SQL list. Shared so every statement that asks "is this task still
 * open" (and computer.agent_has_unfinished_task, which keeps a VM awake) means the same five.
 */
export const UNFINISHED_LIST = UNFINISHED_STATUSES.map((s) => `'${s}'`).join(', ');

/**
 * A user-started root task waits while an earlier unfinished user-started task of the same agent
 * exists in the same thread. The thread id lives in the payload of each task's task.created event,
 * as does the side flag: a side question's task neither waits nor holds another task back.
 */
const SELECT_MUST_WAIT = `SELECT EXISTS (
  SELECT 1
    FROM runtime.task t
    JOIN event_log.event te ON te.task_id = t.id AND te.type = '${TASK_CREATED_EVENT}'
    JOIN runtime.task e ON e.owner_agent_id = t.owner_agent_id AND e.id < t.id
     AND e.status IN (${UNFINISHED_LIST})
     AND e.requested_by = '${USER_REQUESTER}' AND e.routine_id IS NULL
    JOIN event_log.event ee ON ee.task_id = e.id AND ee.type = '${TASK_CREATED_EVENT}'
     AND ee.payload->>'threadId' = te.payload->>'threadId'
     AND ee.payload->>'side' IS DISTINCT FROM 'true'
   WHERE t.id = $1
     AND t.requested_by = '${USER_REQUESTER}' AND t.routine_id IS NULL AND t.parent_task_id IS NULL
     AND te.payload->>'side' IS DISTINCT FROM 'true'
) AS must_wait`;

const SEND_TASK_ALIVE = `SELECT pg_notify('${TASK_ALIVE_CHANNEL}', $1)`;

/** Dependencies of the thread-turn activity. */
export interface ThreadTurnDeps {
  pool: pg.Pool;
  /** Receives task_alive.ping_failed warnings. */
  logger?: CapLogger;
}

/** The thread-turn activities served on the agent-runtime task queue. */
export interface ThreadTurnActivities {
  /** True while the task must wait for earlier unfinished user tasks of its agent in its thread. */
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

/**
 * Create the activity that answers whether a task must still wait its turn. Every call sends one
 * task_alive ping; while the task must wait the ping carries `queued: true`, which is how the chat
 * tells a queued message from a working one. A failed ping is logged and ignored, a failed read
 * (after a plain ping, so the task stays live) throws so Temporal retries the activity.
 * @param deps - pool and optional logger.
 * @returns the thread-turn activity implementations.
 */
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
