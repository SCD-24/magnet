import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { plainName } from './delegation-progress.js';

const SELECT_WRAPPED_UP = `SELECT wrap_up_requested_at IS NOT NULL AS asked
  FROM runtime.task WHERE id = $1`;

export async function wasAskedToWrapUp(
  pool: pg.Pool,
  userId: string,
  childTaskId: string,
): Promise<boolean> {
  try {
    return await withUserContext(pool, userId, async (c) => {
      const res = await c.query<{ asked: boolean }>(SELECT_WRAPPED_UP, [childTaskId]);
      return res.rows[0]?.asked === true;
    });
  } catch {
    return false;
  }
}

export function wrappedUpLine(name: string, kind: 'delegate' | 'sub-agent' = 'delegate'): string {
  const who = kind === 'delegate' ? `@${plainName(name)}` : `sub-agent ${plainName(name)}`;
  return (
    `Platform note: ${who} was asked to wrap up because the wait limit was near, ` +
    'so what follows is a handover, not a finished task. Check what is done before you rely on it.'
  );
}

export const SELECT_REPLY_AFTER_WRAP_UP = `SELECT e.payload FROM event_log.event e
  JOIN runtime.task t ON t.id = e.task_id AND e.user_id = t.user_id
  WHERE e.task_id = $1 AND e.type = '${EVENT_TYPES.agentReply}' AND e.trust = 'untrusted'
    AND e.payload->>'via' IS NULL
    AND t.wrap_up_requested_at IS NOT NULL AND e.occurred_at >= t.wrap_up_requested_at
  ORDER BY e.occurred_at DESC, e.id DESC LIMIT 1`;

export function cancelledAfterWrapUpLine(
  name: string,
  kind: 'delegate' | 'sub-agent' = 'delegate',
): string {
  const who = kind === 'delegate' ? `@${plainName(name)}` : `sub-agent ${plainName(name)}`;
  return `Platform note: ${who} was asked to wrap up and was cancelled before it finished; its last reply follows.`;
}
