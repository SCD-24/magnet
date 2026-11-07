/**
 * BrainAdmin RPC handlers (proto/platform/v1/brain.proto): review, pin, edit and delete the
 * lessons the brain learned, pause or delete a group, set modes, start over and read statistics.
 * Every query runs in withUserContext(user_id) as brain_writer, so RLS scopes it to the tenant.
 */
import { Code, ConnectError } from '@connectrpc/connect';
import type { ConnectRouter, HandlerContext } from '@connectrpc/connect';
import { withUserContext } from '@magnet/db';
import { BrainAdmin, BrainMode, GroupKind } from '@magnet/guard-proto';
import { requireCaller } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ADMIN_CALLERS } from './admin.js';
import type { LessonFix, LessonKind } from './brain/candidates.js';
import { lessonText } from './brain-text.js';
import { ULID_PATTERN } from './context.js';

/** Most characters of a user's lesson text. */
export const MAX_USER_TEXT_CHARS = 1000;
/** Most characters of a group name (a tool or program name). */
export const MAX_GROUP_NAME_CHARS = 200;

type DbMode = 'off' | 'shadow' | 'on';
const MODE_TO_DB = new Map<BrainMode, DbMode>([
  [BrainMode.OFF, 'off'],
  [BrainMode.SHADOW, 'shadow'],
  [BrainMode.ON, 'on'],
]);
const MODE_FROM_DB: Record<DbMode, BrainMode> = {
  off: BrainMode.OFF,
  shadow: BrainMode.SHADOW,
  on: BrainMode.ON,
};
const GROUP_COLUMN = new Map<GroupKind, 'tool' | 'program'>([
  [GroupKind.TOOL, 'tool'],
  [GroupKind.PROGRAM, 'program'],
]);
const GROUP_KIND = { tool: GroupKind.TOOL, program: GroupKind.PROGRAM } as const;

const LESSON_COLUMNS = `l.id, l.tool, l.program, l.subcommand, l.shape_key, l.error_class, l.kind,
  l.fix, l.state, l.pinned, l.user_text, l.tasks_seen, l.worked, l.failed, l.last_used,
  l.first_seen, l.last_seen, l.clean_evidence, l.version, EXISTS (SELECT 1 FROM brain.paused_group p
    WHERE p.paused AND (p.kind, p.name) IN (('tool', l.tool), ('program', l.program))) AS paused,
  (SELECT count(DISTINCT e.task_id) FROM brain.lesson_evidence e WHERE e.lesson_id = l.id)::int
    AS task_count`;
const LIST_SQL = `SELECT ${LESSON_COLUMNS} FROM brain.lesson l
  WHERE l.deleted_at IS NULL AND ($1::boolean OR l.state <> 'archived')
  ORDER BY l.last_seen DESC, l.id`;
const GET_SQL = `SELECT ${LESSON_COLUMNS} FROM brain.lesson l
  WHERE l.id = $1 AND l.deleted_at IS NULL`;
const TASKS_SQL = `SELECT DISTINCT task_id FROM brain.lesson_evidence WHERE lesson_id = $1
  ORDER BY task_id`;
const PIN_SQL = `UPDATE brain.lesson AS l SET pinned = $2, version = version + 1
  WHERE l.id = $1 AND l.deleted_at IS NULL RETURNING ${LESSON_COLUMNS}`;
const EDIT_SQL = `UPDATE brain.lesson AS l SET user_text = $3, pinned = true, version = version + 1
  WHERE l.id = $1 AND l.deleted_at IS NULL AND l.version = $2 RETURNING ${LESSON_COLUMNS}`;
const TOMBSTONE_SQL = `UPDATE brain.lesson SET deleted_at = now(), version = version + 1
  WHERE id = $1 AND deleted_at IS NULL`;
const IN_GROUP = `deleted_at IS NULL AND (($1 = 'tool' AND tool = $2)
  OR ($1 = 'program' AND program = $2))`;
const PAUSED_SQL = 'SELECT kind, name FROM brain.paused_group WHERE paused';
// A toggle keeping the row; a resume sets learn_from so no paused-period outcome is learned.
const PAUSE_GROUP_SQL = `INSERT INTO brain.paused_group AS p (user_id, kind, name)
  VALUES (current_setting('app.user_id', true), $1, $2) ON CONFLICT (user_id, kind, name)
  DO UPDATE SET paused = NOT p.paused, learn_from = CASE WHEN p.paused THEN now() END,
    paused_at = CASE WHEN p.paused THEN p.paused_at ELSE now() END RETURNING paused`;
const DELETE_GROUP_SQL = `WITH unpaused AS (DELETE FROM brain.paused_group WHERE kind = $1
    AND name = $2), gone AS (UPDATE brain.lesson SET deleted_at = now(), version = version + 1
    WHERE ${IN_GROUP} RETURNING 1) SELECT count(*)::int AS lessons, false AS paused FROM gone`;
const MODES_SQL = 'SELECT agent_id, mode FROM brain.setting ORDER BY agent_id NULLS FIRST';
const SET_MODE_SQL = `INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, $2, $3)
  ON CONFLICT (user_id, (COALESCE(agent_id::text, ''))) DO UPDATE SET mode = EXCLUDED.mode`;
// Start over takes the job's per-user lock so a run in flight cannot write back what it read.
const JOB_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';
const CLEAR_LESSONS_SQL = 'DELETE FROM brain.lesson WHERE $1::boolean OR deleted_at IS NULL';
const LEARN_FROM_SQL = `INSERT INTO brain.job_state (user_id, learn_from) VALUES ($1, now())
  ON CONFLICT (user_id) DO UPDATE SET learn_from = now(), updated_at = now()`;
const STATE_COUNTS_SQL = `SELECT
    count(*) FILTER (WHERE deleted_at IS NULL AND state = 'candidate')::int AS candidate,
    count(*) FILTER (WHERE deleted_at IS NULL AND state = 'active')::int AS active,
    count(*) FILTER (WHERE deleted_at IS NULL AND state = 'strong')::int AS strong,
    count(*) FILTER (WHERE deleted_at IS NULL AND state = 'archived')::int AS archived,
    count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS deleted
  FROM brain.lesson`;
const SERVED_COUNTS_SQL = `SELECT count(*) FILTER (WHERE mode = 'shadow')::int AS shadow,
    count(*) FILTER (WHERE matched_own_recovery IS NOT NULL)::int AS scored,
    count(*) FILTER (WHERE matched_own_recovery)::int AS matched
  FROM brain.served`;

interface LessonRow {
  id: string;
  tool: string;
  program: string | null;
  subcommand: string | null;
  shape_key: string;
  error_class: string | null;
  kind: LessonKind;
  fix: LessonFix;
  state: string;
  pinned: boolean;
  user_text: string | null;
  tasks_seen: number;
  worked: number;
  failed: number;
  last_used: Date | null;
  first_seen: Date;
  last_seen: Date;
  clean_evidence: boolean;
  version: number;
  task_count: number;
  paused: boolean;
}

interface Deps {
  readonly pool: pg.Pool;
  readonly logger: Logger;
}
interface UserReq {
  userId: string;
}
type LessonReq = UserReq & { lessonId: string };
type ListReq = UserReq & { groupBy: GroupKind; includeArchived: boolean };
type PinReq = LessonReq & { pinned: boolean };
type EditReq = LessonReq & { expectedVersion: number; userText: string };
type GroupReq = UserReq & { kind: GroupKind; name: string };
type SetModeReq = UserReq & { agentId?: string | undefined; mode: BrainMode };
type StartOverReq = UserReq & { confirmClearDeleted: boolean };

const invalid = (msg: string): ConnectError => new ConnectError(msg, Code.InvalidArgument);
const notFound = (): ConnectError => new ConnectError('not_found', Code.NotFound);

function checkId(name: string, value: string): void {
  if (!ULID_PATTERN.test(value)) throw invalid(`${name} must be a ULID`);
}

function checkLesson(req: LessonReq): void {
  checkId('user_id', req.userId);
  checkId('lesson_id', req.lessonId);
}

function checkEdit(req: EditReq): void {
  checkLesson(req);
  if (!Number.isInteger(req.expectedVersion) || req.expectedVersion < 1) {
    throw invalid('expected_version must be a positive integer');
  }
  if (req.userText.trim() === '') throw invalid('user_text must not be empty');
  if (req.userText.length > MAX_USER_TEXT_CHARS) {
    throw invalid(`user_text must be at most ${String(MAX_USER_TEXT_CHARS)} characters`);
  }
  // Postgres text cannot store NUL.
  if (req.userText.includes('\u0000')) throw invalid('user_text must not contain NUL');
}

function groupColumn(req: GroupReq): 'tool' | 'program' {
  checkId('user_id', req.userId);
  const column = GROUP_COLUMN.get(req.kind);
  if (column === undefined) throw invalid('kind must be tool or program');
  if (req.name === '' || req.name.length > MAX_GROUP_NAME_CHARS) {
    throw invalid(`name must be 1 to ${String(MAX_GROUP_NAME_CHARS)} characters`);
  }
  return column;
}

/** One transaction under the user's RLS context, as brain_writer (a fixed role name). */
function inBrain<T>(pool: pg.Pool, userId: string, fn: (c: pg.PoolClient) => Promise<T>) {
  return withUserContext(pool, userId, async (c) => {
    await c.query('SET LOCAL ROLE brain_writer');
    return fn(c);
  });
}

function groupOf(r: LessonRow, by: GroupKind) {
  // A lesson without a program sits in its tool's group when grouping by program.
  return by === GroupKind.PROGRAM && r.program !== null
    ? { kind: GroupKind.PROGRAM, name: r.program }
    : { kind: GroupKind.TOOL, name: r.tool };
}

/** The user's own text when they edited the lesson, else the text built in code. */
function templateOf(r: LessonRow): string {
  if (r.user_text !== null) return r.user_text;
  const { kind, fix, tool } = r;
  const call = { tool, program: r.program ?? undefined, subcommand: r.subcommand ?? undefined };
  return lessonText({ kind, fix, ...call, shapeKey: r.shape_key, errorClass: r.error_class });
}

function provenanceOf(r: LessonRow) {
  return {
    taskCount: r.task_count,
    firstSeen: r.first_seen.toISOString(),
    lastSeen: r.last_seen.toISOString(),
    cleanEvidence: r.clean_evidence,
    // Evidence rows carry no taint flag; clean_evidence is set once any clean task is seen.
    taintOnly: r.task_count > 0 && !r.clean_evidence,
  };
}

function toLesson(r: LessonRow, by: GroupKind = GroupKind.TOOL) {
  return {
    ...{ id: r.id, group: groupOf(r, by), template: templateOf(r) },
    ...{ worked: r.worked, failed: r.failed, tasksSeen: r.tasks_seen, paused: r.paused },
    lastUsed: r.last_used === null ? '' : r.last_used.toISOString(),
    ...{ state: r.state, pinned: r.pinned, version: r.version, provenance: provenanceOf(r) },
  };
}

type LessonOut = ReturnType<typeof toLesson>;
type Group = LessonOut['group'];
type GroupRow = { lessons?: number; paused: boolean };
const keyOf = (g: Group): string => `${String(g.kind)}:${g.name}`;
const NO_LESSONS = { lessonCount: 0, worked: 0, failed: 0 };
const zero = (group: Group, paused: boolean) => ({ group, paused, ...NO_LESSONS });

/** Group sums; paused by its own row only. Unlisted paused groups of the kind get an entry. */
function totals(lessons: readonly LessonOut[], paused: readonly Group[], by: GroupKind) {
  const isPaused = new Set(paused.map(keyOf));
  const byGroup = new Map<string, ReturnType<typeof zero>>();
  for (const l of lessons) {
    const t = byGroup.get(keyOf(l.group)) ?? zero(l.group, isPaused.has(keyOf(l.group)));
    const sums = { worked: t.worked + l.worked, failed: t.failed + l.failed };
    byGroup.set(keyOf(l.group), { ...t, lessonCount: t.lessonCount + 1, ...sums });
  }
  const unlisted = paused.filter((g) => g.kind === by && !byGroup.has(keyOf(g)));
  for (const g of unlisted) byGroup.set(keyOf(g), zero(g, true));
  return [...byGroup.values()].sort((a, b) => a.group.name.localeCompare(b.group.name));
}

async function listLessons({ pool }: Deps, req: ListReq) {
  checkId('user_id', req.userId);
  const by = req.groupBy === GroupKind.PROGRAM ? GroupKind.PROGRAM : GroupKind.TOOL;
  const [rows, paused] = await inBrain(pool, req.userId, async (c) => {
    const listed = (await c.query<LessonRow>(LIST_SQL, [req.includeArchived])).rows;
    const pauses = await c.query<{ kind: keyof typeof GROUP_KIND; name: string }>(PAUSED_SQL);
    return [listed, pauses.rows.map((r) => ({ kind: GROUP_KIND[r.kind], name: r.name }))] as const;
  });
  const lessons = rows.map((r) => toLesson(r, by));
  lessons.sort((a, b) => a.group.name.localeCompare(b.group.name));
  return { groups: totals(lessons, paused, by), lessons };
}

async function getLesson({ pool }: Deps, req: LessonReq) {
  checkLesson(req);
  return inBrain(pool, req.userId, async (c) => {
    const row = (await c.query<LessonRow>(GET_SQL, [req.lessonId])).rows[0];
    if (row === undefined) throw notFound();
    const tasks = await c.query<{ task_id: string }>(TASKS_SQL, [req.lessonId]);
    return { lesson: toLesson(row), taskIds: tasks.rows.map((t) => t.task_id) };
  });
}

async function pinLesson({ pool }: Deps, req: PinReq) {
  checkLesson(req);
  const row = await inBrain(pool, req.userId, async (c) => {
    return (await c.query<LessonRow>(PIN_SQL, [req.lessonId, req.pinned])).rows[0];
  });
  if (row === undefined) throw notFound();
  return toLesson(row);
}

async function updateLesson({ pool }: Deps, req: EditReq) {
  checkEdit(req);
  const row = await inBrain(pool, req.userId, async (c) => {
    const params = [req.lessonId, req.expectedVersion, req.userText];
    const edited = (await c.query<LessonRow>(EDIT_SQL, params)).rows[0];
    if (edited !== undefined) return edited;
    const current = await c.query(GET_SQL, [req.lessonId]);
    if (current.rows.length === 0) throw notFound();
    throw new ConnectError('version_conflict', Code.Aborted);
  });
  return toLesson(row);
}

async function deleteLesson({ pool, logger }: Deps, req: LessonReq) {
  checkLesson(req);
  const res = await inBrain(pool, req.userId, (c) => c.query(TOMBSTONE_SQL, [req.lessonId]));
  if ((res.rowCount ?? 0) === 0) throw notFound();
  const { userId, lessonId } = req;
  logger.info({ event: 'brain.admin.lesson_deleted', userId, lessonId }, 'brain lesson deleted');
  return {};
}

function groupAction(sql: string, event: string) {
  return async ({ pool, logger }: Deps, req: GroupReq) => {
    const column = groupColumn(req);
    const res = await inBrain(pool, req.userId, (c) => c.query<GroupRow>(sql, [column, req.name]));
    const row = res.rows[0] ?? { paused: false };
    logger.info({ event, userId: req.userId, kind: column, ...row }, event);
    return { paused: row.paused };
  };
}

async function getModes({ pool }: Deps, req: UserReq) {
  checkId('user_id', req.userId);
  const rows = await inBrain(pool, req.userId, async (c) => {
    return (await c.query<{ agent_id: string | null; mode: DbMode }>(MODES_SQL)).rows;
  });
  const settings = rows.map((r) => ({
    ...(r.agent_id === null ? {} : { agentId: r.agent_id }),
    mode: MODE_FROM_DB[r.mode],
  }));
  return { settings };
}

async function setMode({ pool }: Deps, req: SetModeReq) {
  checkId('user_id', req.userId);
  if (req.agentId !== undefined) checkId('agent_id', req.agentId);
  const mode = MODE_TO_DB.get(req.mode);
  if (mode === undefined) throw invalid('mode must be off, shadow or on');
  await inBrain(pool, req.userId, (c) =>
    c.query(SET_MODE_SQL, [req.userId, req.agentId ?? null, mode]),
  );
  return {};
}

async function startOver({ pool, logger }: Deps, req: StartOverReq) {
  checkId('user_id', req.userId);
  const lessons = await inBrain(pool, req.userId, async (c) => {
    await c.query(JOB_LOCK_SQL, [`brain.job:${req.userId}`]);
    for (const table of ['served', 'base_rate', 'lesson_evidence'] as const) {
      await c.query(`DELETE FROM brain.${table}`);
    }
    const cleared = await c.query(CLEAR_LESSONS_SQL, [req.confirmClearDeleted]);
    await c.query(LEARN_FROM_SQL, [req.userId]);
    return cleared.rowCount ?? 0;
  });
  const fields = { userId: req.userId, lessons, clearedDeleted: req.confirmClearDeleted };
  logger.info({ event: 'brain.admin.start_over', ...fields }, 'brain start over');
  return {};
}

type StateCounts = Record<'candidate' | 'active' | 'strong' | 'archived' | 'deleted', number>;
type ServedCounts = Record<'shadow' | 'scored' | 'matched', number>;

async function stats({ pool }: Deps, req: UserReq) {
  checkId('user_id', req.userId);
  const [states, served] = await inBrain(pool, req.userId, async (c) => {
    const s = (await c.query<StateCounts>(STATE_COUNTS_SQL)).rows[0];
    const v = (await c.query<ServedCounts>(SERVED_COUNTS_SQL)).rows[0];
    return [s, v] as [StateCounts, ServedCounts];
  });
  const rate =
    served.scored === 0 ? {} : { matchedOwnRecoveryRate: served.matched / served.scored };
  return {
    lessonsByState: states,
    shadowWouldHaveServed: served.shadow,
    recoveriesScored: served.scored,
    matchedOwnRecovery: served.matched,
    ...rate,
  };
}

/**
 * Build the BrainAdmin RPC handlers (RLS-scoped per user as brain_writer, platform-api only).
 * @param pool - pg pool whose login can SET ROLE brain_writer.
 * @param logger - structured logger for destructive actions (ids and counts only).
 * @returns handler implementations for the BrainAdmin service.
 */
export function createBrainAdminHandlers(pool: pg.Pool, logger: Logger) {
  const deps: Deps = { pool, logger };
  const guard =
    <Req, Res>(run: (d: Deps, req: Req) => Promise<Res>) =>
    async (req: Req, ctx: HandlerContext): Promise<Res> => {
      requireCaller(ctx, ADMIN_CALLERS);
      return run(deps, req);
    };
  return {
    ...{ listLessons: guard(listLessons), getLesson: guard(getLesson) },
    ...{ pinLesson: guard(pinLesson), updateLesson: guard(updateLesson) },
    deleteLesson: guard(deleteLesson),
    pauseGroup: guard(groupAction(PAUSE_GROUP_SQL, 'brain.admin.group_paused')),
    deleteGroup: guard(groupAction(DELETE_GROUP_SQL, 'brain.admin.group_deleted')),
    ...{ getModes: guard(getModes), setMode: guard(setMode) },
    ...{ startOver: guard(startOver), stats: guard(stats) },
  };
}

/**
 * Register the BrainAdmin service on a Connect router.
 * @param router - router to register on.
 * @param pool - pg pool backing the handlers.
 * @param logger - structured logger for the handlers.
 */
export function registerBrainAdmin(router: ConnectRouter, pool: pg.Pool, logger: Logger): void {
  router.service(BrainAdmin, createBrainAdminHandlers(pool, logger));
}
