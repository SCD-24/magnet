/**
 * BrainAdmin Stats: lesson counts, what the brain served and how those tasks fared. Brain tables
 * are read as brain_writer; the user's events (for the health comparison) as memory_engine_reader,
 * the job's read path, so no grant is added. Every query runs under the user's row-level security.
 * Knowledge only: these numbers describe, they grant nothing.
 */
import { withUserContext } from '@magnet/db';
import type pg from 'pg';
import { NOT_RUN_CLASS_PREFIX } from './brain/candidates.js';
import type { CallShape } from './brain/keys.js';
import { MAX_SIGNALS_PER_USER, readSignalRows } from './brain/signals-read.js';
import { toSignal } from './brain/signals.js';
import type { Action, Signal } from './brain/signals.js';
import { BASE_RATE_WINDOW_DAYS, MS_PER_DAY } from './brain/thresholds.js';

const WRITER = 'brain_writer';
const READER = 'memory_engine_reader';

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
// A failure is avoided when a served lesson (mode on, reached the agent) was followed and worked;
// its time saved is the lesson key's typical duration in the user's base rates (none counts 0).
const AVOIDED_SQL = `SELECT count(*)::int AS avoided, coalesce(sum(b.duration_ms_p50), 0)::float8 AS ms
  FROM brain.served s JOIN brain.lesson l ON l.id = s.lesson_id
  LEFT JOIN brain.base_rate b ON b.user_id = s.user_id AND b.key_level = 'shape'
    AND b.key = l.shape_key
  WHERE s.mode = 'on' AND NOT s.withheld AND s.followed AND s.worked`;
const LESSON_TASKS_SQL = `SELECT DISTINCT task_id FROM brain.served
  WHERE mode = 'on' AND NOT withheld`;
const ACTIONS_SQL = `SELECT id, task_id, agent_id, occurred_at FROM event_log.event
  WHERE user_id = $1 AND type = 'tool.outcome' AND occurred_at > $2 AND occurred_at <= $3
    AND NOT starts_with(coalesce(payload->>'errorClass', ''), $5)
  ORDER BY occurred_at DESC, id DESC LIMIT $4`;

/** Signal kinds that make a task bad; a thumbs up clears it (as in signals.ts). */
const BAD_KINDS: ReadonlySet<string> = new Set([
  ...['task_failed', 'denied', 'takeover'],
  'feedback_down',
]);

type StateCounts = Record<'candidate' | 'active' | 'strong' | 'archived' | 'deleted', number>;
type ServedCounts = Record<'shadow' | 'scored' | 'matched', number>;

interface ActionRow {
  id: string;
  task_id: string | null;
  agent_id: string;
  occurred_at: Date;
}

/** Tasks of the user in the window, and those among them that went bad. */
interface TaskHealth {
  readonly tasks: ReadonlySet<string>;
  readonly bad: ReadonlySet<string>;
}

/** toSignal reads only the agent, task and time of an action, so the call itself stays empty. */
const NO_CALL: CallShape = { tool: '', names: [] };

const toAction = (r: ActionRow & { task_id: string }): Action => ({
  ...{ eventId: r.id, taskId: r.task_id, agentId: r.agent_id, occurredAt: r.occurred_at },
  callShape: NO_CALL,
  status: 'ok',
});

function badTasks(signals: readonly Signal[]): Set<string> {
  const kinds = new Map<string, Set<string>>();
  for (const s of signals) kinds.set(s.taskId, (kinds.get(s.taskId) ?? new Set()).add(s.kind));
  const isBad = (k: Set<string>) => !k.has('feedback_up') && [...k].some((x) => BAD_KINDS.has(x));
  return new Set([...kinds].filter(([, k]) => isBad(k)).map(([task]) => task));
}

async function readTaskHealth(c: pg.PoolClient, userId: string, now: Date): Promise<TaskHealth> {
  const from = new Date(now.getTime() - BASE_RATE_WINDOW_DAYS * MS_PER_DAY);
  const rows = await readSignalRows(c, { userId, now, nextId: () => '' }, null);
  const params = [userId, from, now, MAX_SIGNALS_PER_USER, NOT_RUN_CLASS_PREFIX];
  const found = await c.query<ActionRow>(ACTIONS_SQL, params);
  const actions = found.rows.flatMap((r) =>
    r.task_id === null ? [] : [toAction({ ...r, task_id: r.task_id })],
  );
  const signals = rows.flatMap((r) => toSignal(r, actions) ?? []);
  const tasks = new Set([...actions.map((a) => a.taskId), ...signals.map((s) => s.taskId)]);
  return { tasks, bad: badTasks(signals) };
}

function healthOf(lessonTasks: ReadonlySet<string>, { tasks, bad }: TaskHealth) {
  const withLesson = [...tasks].filter((t) => lessonTasks.has(t));
  const without = [...tasks].filter((t) => !lessonTasks.has(t));
  const count = (ids: string[]) => BigInt(ids.length);
  return {
    ...{
      withLessonTasks: count(withLesson),
      withLessonBad: count(withLesson.filter((t) => bad.has(t))),
    },
    ...{
      withoutLessonTasks: count(without),
      withoutLessonBad: count(without.filter((t) => bad.has(t))),
    },
  };
}

async function readBrain(c: pg.PoolClient) {
  const states = (await c.query<StateCounts>(STATE_COUNTS_SQL)).rows[0]!;
  const served = (await c.query<ServedCounts>(SERVED_COUNTS_SQL)).rows[0]!;
  const avoided = (await c.query<{ avoided: number; ms: number }>(AVOIDED_SQL)).rows[0]!;
  const lessonTasks = (await c.query<{ task_id: string }>(LESSON_TASKS_SQL)).rows;
  return { states, served, avoided, lessonTasks: new Set(lessonTasks.map((r) => r.task_id)) };
}

type BrainRead = Awaited<ReturnType<typeof readBrain>>;

function totalsOf({ avoided, lessonTasks }: BrainRead) {
  if (lessonTasks.size === 0) return {};
  const [failuresAvoided, timeSavedMs] = [BigInt(avoided.avoided), BigInt(Math.round(avoided.ms))];
  return { failuresAvoided, timeSavedMs, lessonTasks: BigInt(lessonTasks.size) };
}

function toResponse(brain: BrainRead, health: TaskHealth) {
  const { states, served } = brain;
  const rate =
    served.scored === 0 ? {} : { matchedOwnRecoveryRate: served.matched / served.scored };
  const comparison = health.tasks.size === 0 ? {} : { health: healthOf(brain.lessonTasks, health) };
  return {
    lessonsByState: states,
    shadowWouldHaveServed: served.shadow,
    recoveriesScored: served.scored,
    matchedOwnRecovery: served.matched,
    ...rate,
    ...totalsOf(brain),
    ...comparison,
  };
}

/**
 * The user's brain statistics. failures_avoided, time_saved_ms and lesson_tasks are absent when no
 * lesson was served in mode on; health is absent when the user has no task with an event in the
 * base-rate window.
 * @param pool - pg pool whose login can SET ROLE brain_writer and memory_engine_reader.
 * @param userId - the user whose statistics to read.
 * @returns the StatsResponse fields.
 */
export async function readStats(pool: pg.Pool, userId: string) {
  const { brain, health } = await withUserContext(pool, userId, async (c) => {
    await c.query(`SET LOCAL ROLE ${WRITER}`);
    const brain = await readBrain(c);
    await c.query(`SET LOCAL ROLE ${READER}`);
    return { brain, health: await readTaskHealth(c, userId, new Date()) };
  });
  return toResponse(brain, health);
}
