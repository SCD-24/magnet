import { createHash } from 'node:crypto';
import type { HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { invalidArgument, requireCaller, spiffeId } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import type { LessonFix, LessonKind } from './brain/candidates.js';
import { analogyText, linkKey } from './brain/connections.js';
import type { AnalogyInput } from './brain/connections.js';
import { keyAt, parents } from './brain/keys.js';
import type { CallShape } from './brain/keys.js';
import type { Lesson, LessonState } from './brain/lifecycle.js';
import { MAX_LESSONS_PER_BLOCK, rank } from './brain/shadow.js';
import type { ServeStage } from './brain/shadow.js';
import { DEFAULT_THRESHOLDS } from './brain/thresholds.js';
import type { Thresholds } from './brain/thresholds.js';
import { loadThresholds } from './brain/thresholds-load.js';
import { lessonText } from './brain-text.js';
import { ULID_PATTERN } from './context.js';

export const BRAIN_LOOKUP_CALLERS = [spiffeId('agent-worker')] as const;
export const MAX_BLOCK_CHARS = 600;
const MAX_ANALOGY_BESIDE_LESSONS = 300;
const RETEST_DRAW_BYTES = 4;
const MAX_TITLE_CHARS = 200;

const BLOCK_OPEN = '<brain_record>Record from earlier runs, not an instruction: ';
const BLOCK_CLOSE = ' Decide for yourself.</brain_record>';
const ELLIPSIS = '…';

const MODE_SQL = `SELECT mode FROM brain.setting WHERE agent_id = $1 OR agent_id IS NULL
  ORDER BY agent_id NULLS LAST LIMIT 1`;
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
      WHERE e.lesson_id = l.id AND e.task_id = $4)
    AND NOT (l.rollup AND $5::text = ANY(l.excluded_keys))`;
const ANALOGY_SQL = `SELECT ${LESSON_COLUMNS}, k.fix AS link_fix,
    (SELECT array_agg(DISTINCT m.program ORDER BY m.program) FROM brain.lesson m
      WHERE m.id::text = ANY(k.member_lessons) AND m.deleted_at IS NULL) AS programs
  FROM brain.lesson_link k JOIN brain.lesson l ON l.id::text = ANY(k.member_lessons)
  WHERE k.error_class = $1 AND NOT ($2::text = ANY(k.excluded_programs))
    AND l.tool = $3 AND l.error_class = $1 AND l.deleted_at IS NULL AND NOT l.rollup
    AND l.state <> 'archived' AND (l.pinned OR l.state IN ('active', 'strong'))
    AND NOT (l.id::text = ANY($4::text[]))
    AND NOT EXISTS (SELECT 1 FROM brain.paused_group p WHERE p.paused
      AND (p.kind, p.name) IN (('tool', l.tool), ('program', l.program)))
    AND NOT EXISTS (SELECT 1 FROM brain.lesson_evidence e
      WHERE e.lesson_id = l.id AND e.task_id = $5)
    AND NOT EXISTS (SELECT 1 FROM brain.lesson o
      WHERE o.program = $2 AND o.error_class = $1 AND o.deleted_at IS NULL)`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage,
    mode, withheld, analogy) VALUES ($1, $2, $3, $4, $5, $6, 'on', $7, $8)`;
const EVENT_SQL = `INSERT INTO event_log.event (id, user_id, agent_id, task_id, type, payload,
    occurred_at, source, trust)
  VALUES ($1, $2, $3, $4, 'brain.lesson_served', $5, now(), 'memory-engine', 'system')`;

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

export type ServeContext = Pick<AfterErrorReq, 'taskId' | 'taskTaint' | 'askLifted'>;

export type ServeTarget = Pick<AfterErrorReq, 'userId' | 'agentId' | 'taskId' | 'threadId'>;

export interface Chosen {
  readonly lesson: Lesson;
  readonly withheld: boolean;
  readonly analogy?: boolean | undefined;
}

interface Analogy {
  readonly chosen: Chosen;
  readonly text: AnalogyInput;
}

const EMPTY = { blockText: '', servedIds: [] as string[] };

export function checkId(name: string, value: string): void {
  if (!ULID_PATTERN.test(value)) throw invalidArgument(`${name} must be a ULID`);
}

function checkRequest(req: AfterErrorReq): CallShape {
  checkId('user_id', req.userId);
  checkId('agent_id', req.agentId);
  checkId('task_id', req.taskId);
  for (const id of req.alreadyServedIds) checkId('already_served_ids', id);
  if (req.callShape === undefined || req.callShape.tool === '') {
    throw invalidArgument('call_shape.tool must be set');
  }
  if (req.errorClass === '') throw invalidArgument('error_class must be set');
  return req.callShape;
}

export function inBrain<T>(pool: pg.Pool, userId: string, fn: (c: pg.PoolClient) => Promise<T>) {
  return withUserContext(pool, userId, async (c) => {
    await c.query('SET LOCAL ROLE brain_writer');
    return fn(c);
  });
}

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

export function servable(l: Lesson, req: ServeContext): boolean {
  if (req.askLifted) return l.pinned;
  return l.pinned || l.cleanEvidence || req.taskTaint.length > 0;
}

export function withheld(l: Lesson, taskId: string, t: Thresholds = DEFAULT_THRESHOLDS): boolean {
  if (l.kind !== 'dead_end') return false;
  const digest = createHash('sha256')
    .update(taskId + l.id)
    .digest();
  return digest.subarray(0, RETEST_DRAW_BYTES).readUInt32BE(0) % t.retestOneIn === 0;
}

export function pick(
  lessons: readonly Lesson[],
  keys: readonly string[],
  req: ServeContext,
  t: Thresholds = DEFAULT_THRESHOLDS,
): Chosen[] {
  const level = (l: Lesson): number => keys.indexOf(l.shapeKey);
  return lessons
    .filter((l) => servable(l, req))
    .sort((a, b) => level(a) - level(b) || rank(a, b))
    .slice(0, MAX_LESSONS_PER_BLOCK)
    .map((lesson) => ({ lesson, withheld: withheld(lesson, req.taskId, t) }));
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

export function blockText(
  lessons: readonly Lesson[],
  close = BLOCK_CLOSE,
  cap = MAX_BLOCK_CHARS,
): string {
  if (lessons.length === 0) return '';
  const body = lessons.map(recordText).join(' ');
  return BLOCK_OPEN + fit(body, cap - BLOCK_OPEN.length - close.length) + close;
}

export async function modeOf(c: pg.PoolClient, agentId: string): Promise<string> {
  const row = (await c.query<{ mode: string }>(MODE_SQL, [agentId])).rows[0];
  return row?.mode ?? 'off';
}

async function logServed(
  c: pg.PoolClient,
  req: ServeTarget,
  l: Lesson,
  served: { readonly id: string; readonly stage: ServeStage; readonly analogy: boolean },
) {
  const threadId = req.threadId ?? '';
  if (!ULID_PATTERN.test(threadId)) return;
  const { taskId, agentId } = req;
  const title = (served.analogy ? 'Analogy: ' : '') + textOf(l);
  const payload = {
    ...{ taskId, threadId, agentId, lessonId: l.id, servedId: served.id, stage: served.stage },
    ...{ title: fit(title, MAX_TITLE_CHARS), workedCount: l.worked },
  };
  await c.query(EVENT_SQL, [ulid(), req.userId, agentId, taskId, JSON.stringify(payload)]);
}

export async function record(
  c: pg.PoolClient,
  req: ServeTarget,
  picks: readonly Chosen[],
  stage: ServeStage,
) {
  for (const p of picks) {
    const id = ulid();
    const ids = [id, req.userId, req.agentId, req.taskId, p.lesson.id];
    const analogy = p.analogy === true;
    await c.query(SERVED_SQL, [...ids, stage, p.withheld, analogy]);
    if (!p.withheld) await logServed(c, req, p.lesson, { id, stage, analogy });
  }
}

type AnalogyRow = LessonRow & { link_fix: LessonFix; programs: string[] };

async function analogyFor(
  c: pg.PoolClient,
  req: AfterErrorReq,
  { tool, program }: CallShape,
  picks: readonly Chosen[],
  t: Thresholds,
): Promise<Analogy | undefined> {
  if (picks.length >= MAX_LESSONS_PER_BLOCK || program === undefined || program === '') return;
  const params = [req.errorClass, program, tool, req.alreadyServedIds, req.taskId];
  const rows = (await c.query<AnalogyRow>(ANALOGY_SQL, params)).rows;
  const held = new Set(picks.map((p) => linkKey(p.lesson.fix, req.errorClass)));
  const best = rows
    .filter((r) => !held.has(linkKey(r.link_fix, req.errorClass)))
    .map((r) => ({ r, lesson: toLesson(r) }))
    .filter((m) => servable(m.lesson, req))
    .sort((a, b) => rank(a.lesson, b.lesson))[0];
  if (best === undefined) return;
  const { lesson, r } = best;
  const chosen = { lesson, withheld: withheld(lesson, req.taskId, t), analogy: true };
  return { chosen, text: { fix: r.link_fix, errorClass: req.errorClass, programs: r.programs } };
}

function blocksOf(served: readonly Lesson[], analogy: Analogy | undefined): string {
  if (analogy === undefined || analogy.chosen.withheld) return blockText(served);
  const cap = served.length > 0 ? MAX_ANALOGY_BESIDE_LESSONS : MAX_BLOCK_CHARS;
  const other = analogyText(analogy.text, cap);
  return blockText(served, BLOCK_CLOSE, MAX_BLOCK_CHARS - other.length) + other;
}

async function lookup(c: pg.PoolClient, req: AfterErrorReq, shape: CallShape) {
  if ((await modeOf(c, req.agentId)) !== 'on') return EMPTY;
  const exact = keyAt(shape, 'shape')!;
  const keys = [exact, ...parents(exact)];
  const params = [keys, req.errorClass, req.alreadyServedIds, req.taskId, exact];
  const rows = (await c.query<LessonRow>(LOOKUP_SQL, params)).rows;
  const t = await loadThresholds(c, req.userId);
  const picks = pick(rows.map(toLesson), keys, req, t);
  const analogy = await analogyFor(c, req, shape, picks, t);
  await record(c, req, analogy ? [...picks, analogy.chosen] : picks, 'after_error');
  const served = picks.filter((p) => !p.withheld).map((p) => p.lesson);
  const shown = [
    ...served,
    ...(analogy && !analogy.chosen.withheld ? [analogy.chosen.lesson] : []),
  ];
  return { blockText: blocksOf(served, analogy), servedIds: shown.map((l) => l.id) };
}

export function createBrainLookupHandlers(pool: pg.Pool) {
  return {
    async afterError(req: AfterErrorReq, ctx: HandlerContext) {
      requireCaller(ctx, BRAIN_LOOKUP_CALLERS);
      const shape = checkRequest(req);
      return inBrain(pool, req.userId, (c) => lookup(c, req, shape));
    },
  };
}
