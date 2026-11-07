/**
 * The offline brain job (brain spec sections 5-7, 11-12). Per enabled user, in one transaction
 * under that user's row-level security: read tool.outcome events as memory_engine_reader, then as
 * brain_writer rebuild base rates, merge lessons, and log what shadow mode would have served.
 * Plain arithmetic, safe to re-run: a run over unchanged events changes nothing.
 */
import { lookbackFloor, withSystemContext, withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { ulid } from 'ulid';
import { z } from 'zod';
import { baseRates } from './base-rates.js';
import type { BaseRate } from './base-rates.js';
import { extractCandidates } from './candidates.js';
import { nextLessons, pausedGroups } from './lifecycle.js';
import type { Lesson, LessonEvidence, PausedGroups, PausedRow } from './lifecycle.js';
import { shadowServes } from './shadow.js';
import type { PriorServe, ShadowOutcome, ShadowServe } from './shadow.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './thresholds.js';

/** Most users one run enumerates (brain.list_enabled_users takes a limit and no cursor). */
export const MAX_USERS_PER_RUN = 10_000;
/** Most tool.outcome events read per user per run, newest first. */
export const MAX_OUTCOMES_PER_USER = 50_000;

/** Role that writes the brain tables; it cannot read event_log. */
const WRITER = 'brain_writer';
/** Role that reads event_log, narrowed to the five learned types by brain_reader_event_types. */
const READER = 'memory_engine_reader';

type Mode = 'off' | 'shadow' | 'on';
type ModeOf = (agentId: string) => Mode;

/** Options for runBrainJob. */
export interface BrainJobOptions {
  readonly logger: Logger;
  /** Reference time of the run (default: the wall clock). */
  readonly now?: () => Date;
  /** Mints row ids (default: ulid). */
  readonly nextId?: () => string;
}

/** Result of one job run over all enabled users. */
export interface BrainJobResult {
  readonly users: number;
  readonly failed: number;
}

interface UserRun {
  readonly userId: string;
  readonly now: Date;
  readonly nextId: () => string;
}

/** What one user's run wrote, for the log line. */
interface UserSummary {
  outcomes: number;
  /** True when MAX_OUTCOMES_PER_USER cut the read short (the oldest events were left out). */
  capped: boolean;
  baseRates: number;
  lessons: number;
  served: number;
}

const payloadSchema = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  callShape: z.object({
    tool: z.string().min(1),
    program: z.string().optional(),
    subcommand: z.string().optional(),
    names: z.array(z.string()),
  }),
  status: z.enum(['ok', 'error', 'blocked']),
  errorClass: z.string().min(1),
  taint: z.array(z.string()),
  durationMs: z.number().int().nonnegative().optional(),
  resultBytes: z.number().int().nonnegative().optional(),
});

interface EventRow {
  id: string;
  occurred_at: Date;
  payload: unknown;
}

/** A brain.lesson row as LESSONS_SQL aliases it: Lesson fields, with NULL for absent ones. */
type Absent = 'program' | 'subcommand' | 'deletedAt' | 'lastUsed';
type LessonRow = Omit<Lesson, Absent | 'evidence'> & {
  [K in Absent]: NonNullable<Lesson[K]> | null;
} & { version: number };

type EvidenceRow = LessonEvidence & { lessonId: string };

interface Stored {
  readonly lessons: readonly Lesson[];
  readonly byId: ReadonlyMap<string, Lesson>;
  readonly versions: ReadonlyMap<string, number>;
  readonly paused: PausedGroups;
}

const EVENTS_SQL = `SELECT id, occurred_at, payload FROM event_log.event
  WHERE user_id = $1 AND type = 'tool.outcome' AND occurred_at > $2 AND occurred_at <= $3
    AND ($4::timestamptz IS NULL OR occurred_at >= $4)
  ORDER BY occurred_at DESC, id DESC LIMIT $5`;
const LESSONS_SQL = `SELECT id, tool, program, subcommand, shape_key AS "shapeKey",
  error_class AS "errorClass", kind, fix, state, pinned, deleted_at AS "deletedAt",
  tasks_seen AS "tasksSeen", worked, failed, failed_in_row AS "failedInRow",
  first_seen AS "firstSeen", last_seen AS "lastSeen", last_used AS "lastUsed",
  clean_evidence AS "cleanEvidence", version FROM brain.lesson`;
const PAUSED_SQL = 'SELECT kind, name, paused, learn_from AS "learnFrom" FROM brain.paused_group';
const EVIDENCE_SQL = `SELECT lesson_id AS "lessonId", task_id AS "taskId", event_id AS "eventId",
  outcome, occurred_at AS "occurredAt" FROM brain.lesson_evidence ORDER BY occurred_at, event_id`;
// Base rates are derived data: each run replaces the user's set (same events, same rows).
const DELETE_RATES_SQL = 'DELETE FROM brain.base_rate';
const INSERT_RATES_SQL = `INSERT INTO brain.base_rate (user_id, key_level, key, window_start,
    observations, successes, duration_ms_p50, result_bytes_p50)
  SELECT $1::text, * FROM unnest($2::text[], $3::text[], $4::timestamptz[], $5::int[], $6::int[],
    $7::int[], $8::int[])`;
const INSERT_LESSON_SQL = `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand,
    shape_key, error_class, kind, fix, state, tasks_seen, worked, failed, failed_in_row,
    first_seen, last_seen, last_used, clean_evidence)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
  ON CONFLICT ON CONSTRAINT lesson_identity DO NOTHING`;
// Only derived columns: pins, edits and tombstones are the user's and are never overwritten.
const UPDATE_LESSON_SQL = `UPDATE brain.lesson SET state = $3, tasks_seen = $4, worked = $5,
    failed = $6, failed_in_row = $7, first_seen = $8, last_seen = $9, last_used = $10,
    clean_evidence = $11, version = version + 1
  WHERE id = $1 AND version = $2 AND deleted_at IS NULL`;
const INSERT_EVIDENCE_SQL = `INSERT INTO brain.lesson_evidence
    (id, user_id, lesson_id, task_id, event_id, outcome, occurred_at)
  SELECT id, $1::text, $2::text, task, event, outcome, at
  FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
    AS e(id, task, event, outcome, at)`;
const INSERT_SERVED_SQL = `INSERT INTO brain.served
    (id, user_id, agent_id, task_id, lesson_id, stage, mode, served_at)
  SELECT id, $1::text, agent, task, lesson, stage, 'shadow', at
  FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[])
    AS s(id, agent, task, lesson, stage, at)`;
const SERVED_SQL = `SELECT task_id AS "taskId", lesson_id AS "lessonId", stage,
  served_at AS "servedAt" FROM brain.served WHERE task_id = ANY($1::text[])`;
const SAVE_CURSOR_SQL = `INSERT INTO brain.job_state (user_id, last_event_id) VALUES ($1, $2)
  ON CONFLICT (user_id) DO UPDATE
    SET last_event_id = GREATEST(job_state.last_event_id, EXCLUDED.last_event_id), updated_at = now()
  WHERE job_state.last_event_id IS DISTINCT FROM
    GREATEST(job_state.last_event_id, EXCLUDED.last_event_id)`;

/** SET LOCAL ROLE to one of the two fixed job roles; never interpolates outside input. */
async function asRole(c: pg.PoolClient, role: typeof WRITER | typeof READER): Promise<void> {
  await c.query(`SET LOCAL ROLE ${role}`);
}

const nullable = <T>(v: T | undefined): T | null => (v === undefined ? null : v);

/** Users with any mode but off, across tenants (SECURITY DEFINER; app.user_id plays no part). */
async function listEnabledUsers(pool: pg.Pool): Promise<string[]> {
  return withSystemContext(pool, async (c) => {
    await asRole(c, WRITER);
    const res = await c.query<{ user_id: string }>(
      'SELECT user_id FROM brain.list_enabled_users($1)',
      [MAX_USERS_PER_RUN],
    );
    return res.rows.map((r) => r.user_id);
  });
}

/** Effective mode of an agent: its own setting, else the user default, else off. */
async function loadModes(c: pg.PoolClient): Promise<ModeOf> {
  const res = await c.query<{ agent_id: string | null; mode: Mode }>(
    'SELECT agent_id, mode FROM brain.setting',
  );
  const fallback = res.rows.find((r) => r.agent_id === null)?.mode ?? 'off';
  const byAgent = new Map(res.rows.map((r) => [r.agent_id, r.mode]));
  return (agentId) => byAgent.get(agentId) ?? fallback;
}

async function loadJobState(c: pg.PoolClient) {
  const res = await c.query<{ last_event_id: string | null; learn_from: Date | null }>(
    'SELECT last_event_id, learn_from FROM brain.job_state',
  );
  return { cursor: res.rows[0]?.last_event_id ?? null, learnFrom: res.rows[0]?.learn_from ?? null };
}

function toOutcome(row: EventRow): ShadowOutcome | undefined {
  const parsed = payloadSchema.safeParse(row.payload);
  if (!parsed.success) return undefined;
  return { ...parsed.data, eventId: row.id, occurredAt: row.occurred_at };
}

async function readOutcomes(c: pg.PoolClient, run: UserRun, learnFrom: Date | null) {
  const windowStart = new Date(run.now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const params = [run.userId, windowStart, run.now, learnFrom, MAX_OUTCOMES_PER_USER];
  const res = await c.query<EventRow>(EVENTS_SQL, params);
  const outcomes = res.rows.map(toOutcome).filter((o): o is ShadowOutcome => o !== undefined);
  const ids = res.rows.map((r) => r.id).sort();
  return { outcomes, rows: ids.length, maxEventId: ids.at(-1) };
}

function toLesson(r: Omit<LessonRow, 'version'>, evidence: readonly LessonEvidence[]): Lesson {
  const { program, subcommand, deletedAt, lastUsed, ...rest } = r;
  const names = { program: program ?? undefined, subcommand: subcommand ?? undefined };
  const dates = { deletedAt: deletedAt ?? undefined, lastUsed: lastUsed ?? undefined };
  return { ...rest, ...names, ...dates, evidence };
}

async function loadLessons(c: pg.PoolClient): Promise<Stored> {
  const rows = (await c.query<LessonRow>(LESSONS_SQL)).rows;
  const evidence = new Map<string, LessonEvidence[]>();
  for (const { lessonId, ...row } of (await c.query<EvidenceRow>(EVIDENCE_SQL)).rows) {
    evidence.set(lessonId, [...(evidence.get(lessonId) ?? []), row]);
  }
  const versions = new Map<string, number>();
  const lessons = rows.map(({ version, ...r }) => {
    versions.set(r.id, version);
    return toLesson(r, evidence.get(r.id) ?? []);
  });
  const paused = pausedGroups((await c.query<PausedRow>(PAUSED_SQL)).rows);
  return { lessons, byId: new Map(lessons.map((l) => [l.id, l])), versions, paused };
}

async function writeBaseRates(c: pg.PoolClient, userId: string, rates: readonly BaseRate[]) {
  await c.query(DELETE_RATES_SQL);
  if (rates.length === 0) return;
  await c.query(INSERT_RATES_SQL, [
    userId,
    rates.map((r) => r.keyLevel),
    rates.map((r) => r.key),
    rates.map((r) => r.windowStart),
    rates.map((r) => r.observations),
    rates.map((r) => r.successes),
    rates.map((r) => nullable(r.durationMsP50)),
    rates.map((r) => nullable(r.resultBytesP50)),
  ]);
}

async function insertEvidence(
  c: pg.PoolClient,
  run: UserRun,
  lessonId: string,
  rows: readonly LessonEvidence[],
): Promise<void> {
  if (rows.length === 0) return;
  await c.query(INSERT_EVIDENCE_SQL, [
    run.userId,
    lessonId,
    rows.map(() => run.nextId()),
    rows.map((e) => e.taskId),
    rows.map((e) => e.eventId),
    rows.map((e) => e.outcome),
    rows.map((e) => e.occurredAt),
  ]);
}

const derived = (l: Lesson): unknown[] => [
  ...[l.state, l.tasksSeen, l.worked, l.failed, l.failedInRow],
  ...[l.firstSeen, l.lastSeen, nullable(l.lastUsed), l.cleanEvidence],
];

async function insertLesson(c: pg.PoolClient, run: UserRun, l: Lesson): Promise<boolean> {
  const head = [l.id, run.userId, l.tool, nullable(l.program), nullable(l.subcommand)];
  const identity = [l.shapeKey, l.errorClass, l.kind, JSON.stringify(l.fix)];
  const res = await c.query(INSERT_LESSON_SQL, [...head, ...identity, ...derived(l)]);
  return (res.rowCount ?? 0) > 0;
}

/** Write one lesson if it is new or changed; returns whether a row was written. */
async function writeLesson(c: pg.PoolClient, run: UserRun, stored: Stored, l: Lesson) {
  const before = stored.byId.get(l.id);
  if (before === l) return false;
  if (before === undefined) {
    const inserted = await insertLesson(c, run, l);
    if (inserted) await insertEvidence(c, run, l.id, l.evidence);
    return inserted;
  }
  const res = await c.query(UPDATE_LESSON_SQL, [l.id, stored.versions.get(l.id), ...derived(l)]);
  // A concurrent user edit bumped the version: skip; the next run re-derives this lesson.
  if ((res.rowCount ?? 0) === 0) return false;
  const known = new Set(before.evidence.map((e) => e.eventId));
  await insertEvidence(
    c,
    run,
    l.id,
    l.evidence.filter((e) => !known.has(e.eventId)),
  );
  return true;
}

async function writeServes(c: pg.PoolClient, run: UserRun, serves: readonly ShadowServe[]) {
  if (serves.length === 0) return;
  await c.query(INSERT_SERVED_SQL, [
    run.userId,
    serves.map(() => run.nextId()),
    serves.map((s) => s.agentId),
    serves.map((s) => s.taskId),
    serves.map((s) => s.lessonId),
    serves.map((s) => s.stage),
    serves.map((s) => s.servedAt),
  ]);
}

/** Earlier rows of these tasks, so the per-task and per-block limits hold across runs. */
async function loadServed(c: pg.PoolClient, taskIds: readonly string[]): Promise<PriorServe[]> {
  const res = await c.query<PriorServe>(SERVED_SQL, [[...new Set(taskIds)]]);
  return res.rows;
}

/** Shadow-mode outcomes new since the cursor (with the ULID commit-order lookback). */
function replaySet(outcomes: readonly ShadowOutcome[], modeOf: ModeOf, cursor: string | null) {
  const floor = lookbackFloor(cursor);
  return outcomes.filter(
    (o) => modeOf(o.agentId) === 'shadow' && (floor === null || o.eventId > floor),
  );
}

async function learn(c: pg.PoolClient, run: UserRun, learned: readonly ShadowOutcome[]) {
  const stored = await loadLessons(c);
  const rates = baseRates(learned, run.now);
  const candidates = extractCandidates(learned, rates);
  const lessons = nextLessons(stored.lessons, candidates, { ...run, paused: stored.paused });
  await writeBaseRates(c, run.userId, [...rates.values()]);
  let written = 0;
  for (const l of lessons) if (await writeLesson(c, run, stored, l)) written += 1;
  return { lessons, rates: rates.size, written, paused: stored.paused };
}

/** Takes the per-user job lock (so replicas never interleave) and loads modes and cursor. */
async function begin(c: pg.PoolClient, run: UserRun) {
  await asRole(c, WRITER);
  const lockKey = `brain.job:${run.userId}`;
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey]);
  const modeOf = await loadModes(c);
  return { modeOf, ...(await loadJobState(c)) };
}

async function replayShadow(
  c: pg.PoolClient,
  run: UserRun,
  { lessons, paused }: { lessons: Lesson[]; paused: PausedGroups },
  replay: ShadowOutcome[],
) {
  const served = await loadServed(
    c,
    replay.map((o) => o.taskId),
  );
  const serves = shadowServes(lessons, replay, served, paused);
  await writeServes(c, run, serves);
  return serves.length;
}

async function runUser(c: pg.PoolClient, run: UserRun): Promise<UserSummary> {
  const { modeOf, cursor, learnFrom } = await begin(c, run);
  await asRole(c, READER);
  const read = await readOutcomes(c, run, learnFrom);
  await asRole(c, WRITER);
  // While an agent is off nothing is learned from it (spec section 11).
  const learned = read.outcomes.filter((o) => modeOf(o.agentId) !== 'off');
  const { rates, written, ...after } = await learn(c, run, learned);
  const served = await replayShadow(c, run, after, replaySet(learned, modeOf, cursor));
  if (read.maxEventId !== undefined) await c.query(SAVE_CURSOR_SQL, [run.userId, read.maxEventId]);
  const capped = read.rows >= MAX_OUTCOMES_PER_USER;
  return { outcomes: read.rows, capped, baseRates: rates, lessons: written, served };
}

/** One user's run in its own transaction; a failure is logged and rolled back, never thrown. */
async function runOne(pool: pg.Pool, run: UserRun, logger: Logger): Promise<boolean> {
  const { userId } = run;
  try {
    const summary = await withUserContext(pool, userId, (c) => runUser(c, run));
    logger.info({ event: 'brain.job.user_done', userId, ...summary }, 'brain job user done');
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error({ event: 'brain.job.user_failed', userId, err: message }, 'brain job user failed');
    return false;
  }
}

/**
 * Run the brain job once over every user with a mode other than off. Each user runs in its own
 * transaction under that user's RLS context; a user that fails is logged and rolled back, and the
 * others still run.
 * @param pool - pool whose login can SET ROLE to brain_writer and memory_engine_reader.
 * @param options - logger, clock and id source.
 * @returns how many users ran and how many failed.
 */
export async function runBrainJob(
  pool: pg.Pool,
  options: BrainJobOptions,
): Promise<BrainJobResult> {
  const { logger, now = () => new Date(), nextId = () => ulid() } = options;
  const users = await listEnabledUsers(pool);
  if (users.length >= MAX_USERS_PER_RUN) {
    logger.warn({ event: 'brain.job.user_cap', cap: MAX_USERS_PER_RUN }, 'brain job user cap hit');
  }
  let failed = 0;
  for (const userId of users) {
    if (!(await runOne(pool, { userId, now: now(), nextId }, logger))) failed += 1;
  }
  return { users: users.length, failed };
}
