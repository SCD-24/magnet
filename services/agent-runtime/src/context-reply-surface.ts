import { withUserContext } from '@magnet/db';
import { EVENT_TYPES } from '@magnet/runtime-contracts';
import type pg from 'pg';

/** The event source event-ingestion writes for a message from the web app (messages.ts WEB_SOURCE). */
export const WEB_APP_SOURCE = 'web-app';

/** The channel kinds a message.received may come from (0112 ingestion_insert_types). */
const CHANNEL_SOURCES: readonly string[] = ['slack', 'teams', 'email', 'sms'];

/**
 * The task's source event, read only when it is a user's own message. `source` and `trust` are
 * columns, written by event-ingestion and pinned by the restrictive insert policy
 * ingestion_insert_types (0112), so no payload field, and nothing an agent writes, can set them.
 */
const SOURCE_SQL = `SELECT e.source
  FROM runtime.task t
  JOIN event_log.event e ON e.id = t.source_event_id AND e.user_id = t.user_id
  WHERE t.id = $1 AND e.type = '${EVENT_TYPES.messageReceived}' AND e.trust = 'user'
    AND t.unattended = false AND t.routine_id IS NULL`;

/** Where the user reads this turn's reply: the web chat, an outside channel, or unset (unknown). */
export type ReplySurface = 'web' | 'channel';

/**
 * Where the reply of a task is read, from the task's own source event. `web` only for a task that
 * a user's message from the web app created, with a user present and not a routine run. `channel`
 * for a user's message from Slack, Teams, email or SMS. Unset for everything else: agent messages,
 * delegations, wakes, work-item and routine tasks, sub-agents, an unknown source and a failed read.
 * An unset surface adds no prompt block, so a doubtful turn never learns the upload link.
 * @param pool - database pool.
 * @param req - the task's user and id; no task id gives no surface.
 */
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
    return {}; // A failed read only leaves the hint out; it never fails the turn.
  }
  if (source === WEB_APP_SOURCE) return { replySurface: 'web' };
  if (source !== undefined && CHANNEL_SOURCES.includes(source)) return { replySurface: 'channel' };
  return {};
}
