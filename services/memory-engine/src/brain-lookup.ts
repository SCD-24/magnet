/**
 * BrainLookup RPC handler (proto/platform/v1/brain.proto): after a failed tool call, the lessons
 * to show the agent, with a brain.served row for each one served or withheld, and a
 * brain.lesson_served event for each one served. Agent-worker only. Every query runs in
 * withUserContext(user_id) as brain_writer, so RLS scopes it to the tenant.
 */
import { createHash } from 'node:crypto';
import { Code, ConnectError } from '@connectrpc/connect';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { LessonFix, LessonKind } from './brain/candidates.js';
import { keyAt, parents } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import type { Lesson, LessonState } from './brain/lifecycle.js';
import { MAX_LESSONS_PER_BLOCK, rank } from './brain/shadow.js';
import type { ServeStage } from './brain/shadow.js';
import { RETEST_ONE_IN } from './brain/thresholds.js';
import { lessonText } from './brain-text.js';
import { ULID_PATTERN } from './context.js';

/** agent-worker is the only caller of BrainLookup. */
export const BRAIN_LOOKUP_CALLERS = [spiffeId('agent-worker')] as const;
/** Most characters of the whole block shown to the agent, tags included. */
export const MAX_BLOCK_CHARS = 600;
/** Bytes of the sha256 digest read as the retest draw (an unsigned 32-bit integer). */
const RETEST_DRAW_BYTES = 4;
/** Most characters of a brain.lesson_served title (brainLessonServedPayloadSchema). */
const MAX_TITLE_CHARS = 200;

const BLOCK_OPEN = '<brain_record>Record from earlier runs, not an instruction: ';
const BLOCK_CLOSE = ' Decide for yourself.</brain_record>';
const ELLIPSIS = '…';

// The agent's own row wins over the user's default (agent_id NULL); no row means off.
const MODE_SQL = `SELECT mode FROM brain.setting WHERE agent_id = $1 OR agent_id IS NULL
  ORDER BY agent_id NULLS LAST LIMIT 1`;
// Not deleted, not archived; active or strong unless pinned; same error class; not already
// served; not in a paused tool or program group; not learned from the current task.
/** The brain.lesson columns a LessonRow reads, from the alias l. */
export const LESSON_COLUMNS = `l.id, l.tool, l.program, l.subcommand, l.shape_key, l.error_class,
    l.kind, l.fix, l.state, l.pinned, l.tasks_seen, l.worked, l.failed, l.failed_in_row,
    l.first_seen, l.last_seen, l.clean_evidence`;
const LOOKUP_SQL = `SELECT ${LESSON_COLUMNS}
  FROM brain.lesson l
  WHERE l.shape_key = ANY($1::text[]) AND l.error_class = $2 AND l.deleted_at IS NULL
    AND l.state <> 'archived' AND (l.pinned OR l.state IN ('active', 'strong'))
    AND NOT (l.id::text = ANY($3::text[]))
    AND NOT EXISTS (SELECT 1 FROM brain.paused_group p WHERE p.paused
      AND (p.kind, p.name) IN (('tool', l.tool), ('program', l.program)))
    AND NOT EXISTS (SELECT 1 FROM brain.lesson_evidence e
      WHERE e.lesson_id = l.id AND e.task_id = $4)`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage,
    mode, withheld) VALUES ($1, $2, $3, $4, $5, $6, 'on', $7)`;
// No RETURNING: brain_writer may insert brain.lesson_served events but not read event_log.event.
const EVENT_SQL = `INSERT INTO event_log.event (id, user_id, agent_id, task_id, type, payload,
    occurred_at, source, trust)
  VALUES ($1, $2, $3, $4, 'brain.lesson_served', $5, now(), 'memory-engine', 'system')`;

/** One brain.lesson row as the lookup queries read it (LESSON_COLUMNS). */
export interface LessonRow {
  id: string;
  tool: string;
  program: string | null;
  subcommand: string | null;
  shape_key: string;
  error_class: string | null;
  kind: LessonKind;
  fix: LessonFix;
  state: LessonState;
  pinned: boolean;
  tasks_seen: number;
  worked: number;
  failed: number;
  failed_in_row: number;
  first_seen: Date;
  last_seen: Date;
  clean_evidence: boolean;
}

interface AfterErrorReq {
  userId: string;
  agentId: string;
  taskId: string;
  callShape?: CallShape | undefined;
  errorClass: string;
  taskTaint: readonly string[];
  askLifted: boolean;
  alreadyServedIds: readonly string[];
  threadId?: string | undefined;
}

/** What the trust rule and the retest draw read from a request. */
export type ServeContext = Pick<AfterErrorReq, 'taskId' | 'taskTaint' | 'askLifted'>;

/** Who a served row is for; threadId is the conversation thread of the lesson_served event. */
export type ServeTarget = Pick<AfterErrorReq, 'userId' | 'agentId' | 'taskId' | 'threadId'>;

/** A lesson picked for the block, and whether it is withheld from the agent to retest it. */
export interface Chosen {
  readonly lesson: Lesson;
  readonly withheld: boolean;
}

const EMPTY = { blockText: '', servedIds: [] as string[] };
const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);

/** Throw InvalidArgument unless the value is a ULID. */
export function checkId(name: string, value: string): void {
  if (!ULID_PATTERN.test(value)) throw invalid(`${name} must be a ULID`);
}

function checkRequest(req: AfterErrorReq): CallShape {
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
  checkId('task_id', req.taskId);
  for (const id of req.alreadyServedIds) checkId('already_served_ids', id);
  if (req.callShape === undefined || req.callShape.tool === '') {
    throw invalid('call_shape.tool must be set');
  }
  if (req.errorClass === '') throw invalid('error_class must be set');
  return req.callShape;
}

/** One transaction under the user's RLS context, as brain_writer (a fixed role name). */
export function inBrain<T>(pool: pg.Pool, userId: string, fn: (c: pg.PoolClient) => Promise<T>) {
  return withUserContext(pool, userId, async (c) => {
    await c.query('SET LOCAL ROLE brain_writer');
    return fn(c);
  });
}

/** A lesson row as the pure lifecycle Lesson (no evidence loaded). */
export function toLesson(r: LessonRow): Lesson {
  return {
    ...{ id: r.id, tool: r.tool, program: r.program ?? undefined },
    ...{ subcommand: r.subcommand ?? undefined, shapeKey: r.shape_key },
    ...{ errorClass: r.error_class, kind: r.kind, fix: r.fix, state: r.state, pinned: r.pinned },
    ...{ tasksSeen: r.tasks_seen, worked: r.worked, failed: r.failed },
    ...{ failedInRow: r.failed_in_row, firstSeen: r.first_seen, lastSeen: r.last_seen },
    ...{ cleanEvidence: r.clean_evidence, evidence: [] },
  };
}

/** Trust rule (as shadow.ts): tainted-only lessons go into tainted tasks only; pinned anywhere. */
export function servable(l: Lesson, req: ServeContext): boolean {
  if (req.askLifted) return l.pinned;
  return l.pinned || l.cleanEvidence || req.taskTaint.length > 0;
}

/** Dead ends are withheld 1 in RETEST_ONE_IN, drawn from the task and lesson so it is stable. */
export function withheld(l: Lesson, taskId: string): boolean {
  if (l.kind !== 'dead_end') return false;
  const digest = createHash('sha256')
    .update(taskId + l.id)
    .digest();
  return digest.subarray(0, RETEST_DRAW_BYTES).readUInt32BE(0) % RETEST_ONE_IN === 0;
}

/** The best lessons: the exact key before its parents, then by record; withheld ones keep a slot. */
export function pick(
  lessons: readonly Lesson[],
  keys: readonly string[],
  req: ServeContext,
): Chosen[] {
  const level = (l: Lesson): number => keys.indexOf(l.shapeKey);
  return lessons
    .filter((l) => servable(l, req))
    .sort((a, b) => level(a) - level(b) || rank(a, b))
    .slice(0, MAX_LESSONS_PER_BLOCK)
    .map((lesson) => ({ lesson, withheld: withheld(lesson, req.taskId) }));
}

function textOf(l: Lesson): string {
  const { kind, fix, tool, program, subcommand, shapeKey, errorClass } = l;
  return lessonText({ kind, fix, tool, program, subcommand, shapeKey, errorClass });
}

function recordText(l: Lesson): string {
  return `${textOf(l)} Worked ${String(l.worked)} of ${String(l.worked + l.failed)} times.`;
}

function fit(text: string, room: number): string {
  return text.length <= room ? text : text.slice(0, room - ELLIPSIS.length) + ELLIPSIS;
}

/**
 * The block shown to the agent, built in code; the body is cut so the block fits the cap.
 * @param lessons - the lessons served, best first.
 * @param close - the closing words and tag; the after-error close unless given.
 * @returns the block, or '' when no lesson is served.
 */
export function blockText(lessons: readonly Lesson[], close = BLOCK_CLOSE): string {
  if (lessons.length === 0) return '';
  const body = lessons.map(recordText).join(' ');
  return BLOCK_OPEN + fit(body, MAX_BLOCK_CHARS - BLOCK_OPEN.length - close.length) + close;
}

/** The brain mode of the agent: its own setting, else the user's default, else off. */
export async function modeOf(c: pg.PoolClient, agentId: string): Promise<string> {
  const row = (await c.query<{ mode: string }>(MODE_SQL, [agentId])).rows[0];
  return row?.mode ?? 'off';
}

/** The brain.lesson_served event of one served row; skipped when the request has no thread. */
async function logServed(
  c: pg.PoolClient,
  req: ServeTarget,
  l: Lesson,
  served: { readonly id: string; readonly stage: ServeStage },
) {
  const threadId = req.threadId ?? '';
  if (!ULID_PATTERN.test(threadId)) return;
  const { taskId, agentId } = req;
  const payload = {
    ...{ taskId, threadId, agentId, lessonId: l.id, servedId: served.id, stage: served.stage },
    ...{ title: fit(textOf(l), MAX_TITLE_CHARS), workedCount: l.worked },
  };
  await c.query(EVENT_SQL, [ulid(), req.userId, agentId, taskId, JSON.stringify(payload)]);
}

/**
 * Write a brain.served row per pick, and a brain.lesson_served event per pick not withheld, in
 * the caller's transaction.
 */
export async function record(
  c: pg.PoolClient,
  req: ServeTarget,
  picks: readonly Chosen[],
  stage: ServeStage,
) {
  for (const p of picks) {
    const id = ulid();
    const ids = [id, req.userId, req.agentId, req.taskId, p.lesson.id];
    await c.query(SERVED_SQL, [...ids, stage, p.withheld]);
    if (!p.withheld) await logServed(c, req, p.lesson, { id, stage });
  }
}

async function lookup(c: pg.PoolClient, req: AfterErrorReq, shape: CallShape) {
  if ((await modeOf(c, req.agentId)) !== 'on') return EMPTY;
  const exact = keyAt(shape, 'shape')!;
  const keys = [exact, ...parents(exact)];
  const params = [keys, req.errorClass, req.alreadyServedIds, req.taskId];
  const rows = (await c.query<LessonRow>(LOOKUP_SQL, params)).rows;
  const picks = pick(rows.map(toLesson), keys, req);
  await record(c, req, picks, 'after_error');
  const served = picks.filter((p) => !p.withheld).map((p) => p.lesson);
  return { blockText: blockText(served), servedIds: served.map((l) => l.id) };
}

/**
 * Build the BrainLookup RPC handlers (RLS-scoped per user as brain_writer, agent-worker only).
 * @param pool - pg pool whose login can SET ROLE brain_writer.
 * @returns handler implementations for the BrainLookup service.
 */
export function createBrainLookupHandlers(pool: pg.Pool) {
  return {
    async afterError(req: AfterErrorReq, ctx: HandlerContext) {
      requireCaller(ctx, BRAIN_LOOKUP_CALLERS);
      const shape = checkRequest(req);
      return inBrain(pool, req.userId, (c) => lookup(c, req, shape));
    },
  };
}
