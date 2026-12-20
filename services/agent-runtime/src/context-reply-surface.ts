import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';

export const WEB_APP_SOURCE = 'web-app';

const CHANNEL_SOURCES: readonly string[] = ['slack', 'teams', 'email', 'sms'];

const SOURCE_SQL = `SELECT e.source
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.id = $1 AND e.type = '${EVENT_TYPES.messageReceived}' AND e.trust = 'user'
    AND t.unattended = false AND t.routine_id IS NULL`;

export type ReplySurface = 'web' | 'channel';

export async function replySurface(
  pool: pg.Pool,
  req: { userId: string; taskId: string | undefined },
): Promise<{ replySurface?: ReplySurface }> {
  const { taskId } = req;
  if (taskId === undefined) return {};
  let source: string | undefined;
  try {
    source = await withUserContext(pool, req.userId, async (c) => {
      const res = await c.query<{ source: string }>(SOURCE_SQL, [taskId]);
      return res.rows[0]?.source;
    });
  } catch {
    return {};
  }
  if (source === WEB_APP_SOURCE) return { replySurface: 'web' };
  if (source !== undefined && CHANNEL_SOURCES.includes(source)) return { replySurface: 'channel' };
  return {};
}
