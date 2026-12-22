import type { IncomingMessage, ServerResponse } from 'node:http';
import { withUserContext } from '@magnet/db';
import type { TaskStatusResponse } from '@magnet/api-contract';
import type pg from 'pg';
import { HTTP_NOT_FOUND, HTTP_OK, ULID, fail, invalidId, send } from './rooms-http.js';
import type { Outcome } from './rooms-http.js';

export const TASK_STATUS_PATH = /^\/v1\/tasks\/([^/]+)\/status$/;

export interface TaskStatusDeps {
  pool: pg.Pool;
}

const HTTP_TOO_MANY = 429;
const MS_PER_SECOND = 1000;
export const STATUS_MIN_INTERVAL_MS = 2000;
const LIMITER_MAX_KEYS = 10_000;

const UNFINISHED =
  "('queued', 'running', 'awaiting_approval', 'awaiting_control', 'awaiting_delegations')";

const SUMMARY_SQL = `SELECT min(occurred_at) FILTER (WHERE type = 'task.created') AS started_at,
    max(occurred_at) AS last_at,
    coalesce(bool_or(type IN ('task.completed', 'task.failed', 'task.cancelled')), false) AS finished
  FROM event_log.event WHERE task_id = $1 AND user_id = $2`;

const AHEAD_SQL = `SELECT e.id AS ahead_id
  FROM runtime.task t
  JOIN event_log.event te ON te.task_id = t.id AND te.type = 'task.created'
  JOIN runtime.task e ON e.owner_agent_id = t.owner_agent_id AND e.id < t.id
   AND e.status IN ${UNFINISHED}
   AND (e.requested_by = 'user' OR e.requested_by LIKE 'agent:%')
   AND e.routine_id IS NULL AND e.parent_task_id IS NULL AND e.mode <> 'proactive'
  JOIN event_log.event ee ON ee.task_id = e.id AND ee.type = 'task.created'
   AND ee.payload->>'threadId' = te.payload->>'threadId'
   AND ee.payload->>'side' IS DISTINCT FROM 'true'
 WHERE t.id = $1
   AND (t.requested_by = 'user' OR t.requested_by LIKE 'agent:%')
   AND t.routine_id IS NULL AND t.parent_task_id IS NULL AND t.mode <> 'proactive'
   AND te.payload->>'side' IS DISTINCT FROM 'true' AND e.user_id = $2
 ORDER BY e.id LIMIT 1`;

const EVENTS_SQL = `SELECT type, occurred_at, payload->>'requestId' AS request_id,
    payload->>'request_id' AS approval_request_id, payload->>'toolRef' AS tool_ref,
    payload->>'action' AS action, payload->>'status' AS status
  FROM event_log.event
  WHERE task_id = $1 AND user_id = $2
    AND type IN ('tool.started', 'tool.outcome', 'approval.requested', 'approval.decided')
  ORDER BY id`;

const OPEN_QUESTIONS_SQL = `SELECT a.occurred_at, a.payload->>'expiresAt' AS expires_at
  FROM event_log.event a
  WHERE a.task_id = $1 AND a.user_id = $2 AND a.type = 'question.asked'
    AND NOT EXISTS (
      SELECT 1 FROM event_log.event r
      WHERE r.user_id = $2 AND r.type IN ('question.answered', 'question.expired')
        AND r.payload->>'id' = a.payload->>'id')
  ORDER BY a.id DESC`;

interface QuestionRow {
  occurred_at: Date;
  expires_at: string | null;
}

interface SummaryRow {
  started_at: Date | null;
  last_at: Date | null;
  finished: boolean;
}

interface EventRow {
  type: string;
  occurred_at: Date;
  request_id: string | null;
  approval_request_id: string | null;
  tool_ref: string | null;
  action: string | null;
  status: string | null;
}

const NEITHER = new Set(['denied', 'expired', 'cancelled']);

interface Progress {
  current: TaskStatusResponse['current'];
  stepsDone: number;
  stepsFailed: number;
  approval: TaskStatusResponse['approval'];
}

function toCurrent(row: EventRow | undefined): Progress['current'] {
  if (!row) return null;
  const startedAt = row.occurred_at.toISOString();
  return { toolRef: row.tool_ref ?? '', action: row.action ?? '', startedAt };
}

function toApproval(asked: Set<string>, started: Map<string, EventRow>): Progress['approval'] {
  const id = [...asked][0];
  if (id === undefined) return null;
  const via = started.get(id);
  return { toolRef: via?.tool_ref ?? '', action: via?.action ?? '' };
}

export function foldProgress(rows: EventRow[]): Progress {
  const started = new Map<string, EventRow>();
  const ended = new Set<string>();
  const asked = new Set<string>();
  let stepsDone = 0;
  let stepsFailed = 0;
  for (const row of rows) {
    const id = row.request_id ?? '';
    if (row.type === 'tool.started') started.set(id, row);
    else if (row.type === 'tool.outcome') {
      ended.add(id);
      asked.delete(id);
      if (row.status === 'ok') stepsDone += 1;
      else if (!NEITHER.has(row.status ?? '')) stepsFailed += 1;
    } else if (row.type === 'approval.requested') asked.add(row.approval_request_id ?? '');
    else asked.delete(row.approval_request_id ?? '');
  }
  const live = [...started].filter(([id]) => !ended.has(id)).map(([, row]) => row);
  return {
    current: toCurrent(live[live.length - 1]),
    stepsDone,
    stepsFailed,
    approval: toApproval(asked, started),
  };
}

export function openQuestion(
  rows: QuestionRow[],
  asOfMs: number,
): NonNullable<TaskStatusResponse['question']> | null {
  for (const row of rows) {
    const expires = Date.parse(row.expires_at ?? '');
    if (Number.isNaN(expires) || expires <= asOfMs) continue;
    return { askedAt: row.occurred_at.toISOString(), expiresAt: new Date(expires).toISOString() };
  }
  return null;
}

const limiter = new Map<string, number>();

export function allowStatusRead(key: string, nowMs: number): boolean {
  const last = limiter.get(key);
  if (last !== undefined && nowMs - last < STATUS_MIN_INTERVAL_MS) return false;
  if (limiter.size >= LIMITER_MAX_KEYS) {
    for (const [k, at] of limiter) if (nowMs - at >= STATUS_MIN_INTERVAL_MS) limiter.delete(k);
  }
  limiter.set(key, nowMs);
  return true;
}

export function resetStatusLimiter(): void {
  limiter.clear();
}

const FINISHED: Omit<TaskStatusResponse, 'asOf'> = {
  state: 'finished',
  subject: null,
  current: null,
  stepsDone: 0,
  stepsFailed: 0,
  approval: null,
};

type Summary = NonNullable<Awaited<ReturnType<typeof summary>>>;

async function summary(c: pg.PoolClient, taskId: string, userId: string) {
  const row = (await c.query<SummaryRow>(SUMMARY_SQL, [taskId, userId])).rows[0];
  return row?.started_at ? { ...row, started_at: row.started_at } : undefined;
}

async function subjectOf(c: pg.PoolClient, userId: string, taskId: string, own: Summary) {
  const aheadId = (await c.query<{ ahead_id: string }>(AHEAD_SQL, [taskId, userId])).rows[0]
    ?.ahead_id;
  const ahead = aheadId === undefined ? undefined : await summary(c, aheadId, userId);
  return ahead && aheadId
    ? { id: aheadId, sum: ahead, queued: true }
    : { id: taskId, sum: own, queued: false };
}

async function openQuestionOf(c: pg.PoolClient, taskId: string, userId: string, asOf: string) {
  const rows = (await c.query<QuestionRow>(OPEN_QUESTIONS_SQL, [taskId, userId])).rows;
  return openQuestion(rows, Date.parse(asOf));
}

interface BodyParts {
  asOf: string;
  queued: boolean;
  sum: Summary;
  progress: Progress;
  question: TaskStatusResponse['question'];
}

function statusBody({ asOf, queued, sum, progress, question }: BodyParts): TaskStatusResponse {
  const waiting = progress.approval !== null || question != null;
  return {
    asOf,
    state: queued ? 'queued' : waiting ? 'awaiting_approval' : 'running',
    subject: {
      relation: queued ? 'ahead' : 'own',
      visible: true,
      startedAt: sum.started_at.toISOString(),
      lastEventAt: sum.last_at ? sum.last_at.toISOString() : null,
    },
    ...progress,
    ...(question ? { question } : {}),
  };
}

async function read(
  c: pg.PoolClient,
  userId: string,
  taskId: string,
  asOf: string,
): Promise<Outcome> {
  const own = await summary(c, taskId, userId);
  if (!own) return fail(HTTP_NOT_FOUND, 'not_found', 'task not found');
  if (own.finished) return { status: HTTP_OK, body: { asOf, ...FINISHED } };
  const { id, sum, queued } = await subjectOf(c, userId, taskId, own);
  const progress = foldProgress((await c.query<EventRow>(EVENTS_SQL, [id, userId])).rows);
  const question = await openQuestionOf(c, id, userId, asOf);
  const body = statusBody({ asOf, queued, sum, progress, question });
  return { status: HTTP_OK, body };
}

export function isTaskStatusRoute(method: string | undefined, path: string): boolean {
  return method === 'GET' && TASK_STATUS_PATH.test(path);
}

export async function handleTaskStatus(
  deps: TaskStatusDeps,
  userId: string,
  path: string,
  res: ServerResponse,
  nowMs: number = Date.now(),
): Promise<void> {
  const taskId = TASK_STATUS_PATH.exec(path)?.[1] ?? '';
  if (!ULID.test(taskId)) return send(res, invalidId('task'));
  if (!allowStatusRead(`${userId}:${taskId}`, nowMs)) {
    res.setHeader('Retry-After', String(Math.ceil(STATUS_MIN_INTERVAL_MS / MS_PER_SECOND)));
    return send(res, fail(HTTP_TOO_MANY, 'rate_limited', 'status was read too recently'));
  }
  const asOf = new Date(nowMs).toISOString();
  send(res, await withUserContext(deps.pool, userId, (c) => read(c, userId, taskId, asOf)));
}

export function dispatchTaskStatus(
  deps: TaskStatusDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  return isTaskStatusRoute(req.method, path) ? handleTaskStatus(deps, userId, path, res) : null;
}
