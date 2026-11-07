/**
 * BrainLookup StrongKeys and BeforeCall handlers (proto/platform/v1/brain.proto): the keys of the
 * strong lessons, and before a call at most one strong lesson in place of the call, with a
 * brain.served row for it (served or withheld) and a brain.lesson_served event when served.
 * Agent-worker only. Every query runs in withUserContext(user_id) as brain_writer.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { requireCaller } from '@magnet/service-kit';
import type pg from 'pg';
import {
  BRAIN_LOOKUP_CALLERS,
  LESSON_COLUMNS,
  blockText,
  checkId,
  inBrain,
  modeOf,
  pick,
  record,
  toLesson,
} from './brain-lookup.js';
import type { LessonRow } from './brain-lookup.js';
import { keyAt } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import { loadThresholds } from './brain/thresholds-load.js';

/** At most this many lessons in place of one call. */
const BEFORE_CALL_LESSONS = 1;
const BEFORE_CLOSE = ' This call was not run. Call it again to run it as proposed.</brain_record>';

// Strong unless pinned; not deleted, not archived; not in a paused tool or program group; never
// a roll-up (those are served after an error only).
const STRONG_WHERE = `l.deleted_at IS NULL AND l.state <> 'archived' AND NOT l.rollup
    AND (l.pinned OR l.state = 'strong')
    AND NOT EXISTS (SELECT 1 FROM brain.paused_group p WHERE p.paused
      AND (p.kind, p.name) IN (('tool', l.tool), ('program', l.program)))`;
const KEYS_SQL = `SELECT DISTINCT l.shape_key FROM brain.lesson l WHERE ${STRONG_WHERE}
  ORDER BY l.shape_key`;
// The exact key only; not learned from this task; never twice before a call in one task.
const BEFORE_SQL = `SELECT ${LESSON_COLUMNS} FROM brain.lesson l
  WHERE l.shape_key = $1 AND ${STRONG_WHERE}
    AND NOT EXISTS (SELECT 1 FROM brain.lesson_evidence e
      WHERE e.lesson_id = l.id AND e.task_id = $2)
    AND NOT EXISTS (SELECT 1 FROM brain.served s
      WHERE s.task_id = $2 AND s.lesson_id = l.id AND s.stage = 'before_call')`;
// Concurrent BeforeCalls of one task wait here, so the once-per-task check sees committed rows.
const TASK_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('brain.before_call:' || $1, 0))`;

interface StrongKeysReq {
  userId: string;
  agentId: string;
  taskId: string;
}

interface BeforeCallReq extends StrongKeysReq {
  threadId: string;
  callShape?: CallShape | undefined;
  skillLoaded: boolean;
}

interface Block {
  blockText: string;
  servedIds: string[];
}

const empty = (): Block => ({ blockText: '', servedIds: [] });

function checkIds(req: StrongKeysReq): void {
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
  checkId('task_id', req.taskId);
}

function checkBeforeCall(req: BeforeCallReq): CallShape {
  checkIds(req);
  if (req.callShape === undefined || req.callShape.tool === '') {
    throw new ConnectError('call_shape.tool must be set', Code.InvalidArgument);
  }
  return req.callShape;
}

async function strongKeysOf(c: pg.PoolClient, agentId: string): Promise<{ keys: string[] }> {
  if ((await modeOf(c, agentId)) !== 'on') return { keys: [] };
  const rows = (await c.query<{ shape_key: string }>(KEYS_SQL)).rows;
  return { keys: rows.map((r) => r.shape_key) };
}

/** The request carries no taint, so tainted-only lessons are never served before a call. */
async function serveBefore(c: pg.PoolClient, req: BeforeCallReq, shape: CallShape) {
  if ((await modeOf(c, req.agentId)) !== 'on') return empty();
  await c.query(TASK_LOCK_SQL, [req.taskId]);
  const key = keyAt(shape, 'shape')!;
  const rows = (await c.query<LessonRow>(BEFORE_SQL, [key, req.taskId])).rows;
  const trust = { taskId: req.taskId, taskTaint: [], askLifted: false };
  const t = await loadThresholds(c, req.userId);
  const picks = pick(rows.map(toLesson), [key], trust, t).slice(0, BEFORE_CALL_LESSONS);
  await record(c, req, picks, 'before_call');
  const served = picks.filter((p) => !p.withheld).map((p) => p.lesson);
  return { blockText: blockText(served, BEFORE_CLOSE), servedIds: served.map((l) => l.id) };
}

/**
 * Build the StrongKeys and BeforeCall handlers (RLS-scoped per user as brain_writer, agent-worker
 * only), served on the BrainLookup service beside AfterError.
 * @param pool - pg pool whose login can SET ROLE brain_writer.
 * @returns handler implementations for StrongKeys and BeforeCall.
 */
export function createBeforeCallHandlers(pool: pg.Pool) {
  return {
    async strongKeys(req: StrongKeysReq, ctx: HandlerContext) {
      requireCaller(ctx, BRAIN_LOOKUP_CALLERS);
      checkIds(req);
      return inBrain(pool, req.userId, (c) => strongKeysOf(c, req.agentId));
    },
    async beforeCall(req: BeforeCallReq, ctx: HandlerContext): Promise<Block> {
      requireCaller(ctx, BRAIN_LOOKUP_CALLERS);
      const shape = checkBeforeCall(req);
      if (req.skillLoaded) return empty();
      return inBrain(pool, req.userId, (c) => serveBefore(c, req, shape));
    },
  };
}
