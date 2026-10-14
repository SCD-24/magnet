import { withUserContext } from '@magnet/db';
import type { RuntimeActivities } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { ulid } from 'ulid';

const EVENT_SOURCE = 'agent-runtime';
const EVENT_TRUST = 'system';
const TASK_EVENT_PREFIX = 'task.';

/** Dependencies of the runtime activities. */
export interface RuntimeActivityDeps {
  pool: pg.Pool;
  memory: {
    buildContext(req: { userId: string; agentId: string; threadId: string }): Promise<{
      turns: { role: string; text: string; createdAt: string }[];
      memoryItems: { kind: string; content: string; scope: string }[];
    }>;
  };
  agents: {
    getAgent(req: {
      userId: string;
      agentId: string;
    }): Promise<{ instructions: string; modelClass: string; definitionVersion?: string }>;
  };
  newId?: () => string;
}

function buildContextActivity(deps: RuntimeActivityDeps): RuntimeActivities['buildContext'] {
  return async ({ userId, agentId, threadId }) => {
    const [ctx, agent] = await Promise.all([
      deps.memory.buildContext({ userId, agentId, threadId }),
      deps.agents.getAgent({ userId, agentId }),
    ]);
    return {
      context: { turns: ctx.turns, memoryItems: ctx.memoryItems },
      instructions: agent.instructions,
      modelClass: agent.modelClass,
      tools: [],
      definitionVersion: agent.definitionVersion ?? '',
    };
  };
}

function appendTaskEventActivity(
  deps: RuntimeActivityDeps,
  newId: () => string,
): RuntimeActivities['appendTaskEvent'] {
  return async ({ taskId, userId, type, payload }) => {
    if (!type.startsWith(TASK_EVENT_PREFIX)) {
      throw new Error('appendTaskEvent: only task.* events are allowed');
    }
    const eventId = newId();
    await withUserContext(deps.pool, userId, (c) =>
      c.query(
        `INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
           VALUES ($1, NULL, $2, $3, $4, now(), $5, $6, $7)`,
        [eventId, taskId, type, JSON.stringify(payload), userId, EVENT_SOURCE, EVENT_TRUST],
      ),
    );
    return { eventId };
  };
}

/**
 * Create the activities served on the agent-runtime task queue.
 * @param deps - pool, memory and agent clients, optional id generator.
 * @returns the activity implementations.
 */
export function createRuntimeActivities(deps: RuntimeActivityDeps): RuntimeActivities {
  return {
    async setTaskStatus({ userId, taskId, status }) {
      await withUserContext(deps.pool, userId, (c) =>
        c.query('UPDATE runtime.task SET status = $1 WHERE id = $2', [status, taskId]),
      );
    },
    buildContext: buildContextActivity(deps),
    appendTaskEvent: appendTaskEventActivity(deps, deps.newId ?? ulid),
  };
}
