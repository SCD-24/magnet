import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { toolOutcomePayloadSchema } from '../../../../packages/runtime-contracts/src/tool-outcome.js';
import { unique } from '../context-harness.js';
import { runBrainJob } from './job.js';
import { keyAt } from './keys.js';
import type { CallShape } from './keys.js';
import { pausedGroups } from './lifecycle.js';
import { tuneUser } from './tuner-run.js';

const hasDb = Boolean(process.env.DATABASE_URL);
// The other brain suites' clock: their concurrent job runs cover this suite's users too, so a run
// at another time would learn over (and archive) their lessons.
const NOW = new Date('2026-06-01T00:00:00Z');
const DAY_MS = 86_400_000;
const logger = createLogger('memory-engine-test', 'silent');
const FAIL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const TABLES = [
  'setting',
  'job_state',
  'threshold',
  'threshold_change',
  'lesson_evidence',
  'lesson',
];
const ago = (days: number): Date => new Date(NOW.getTime() - days * DAY_MS);
const after = (from: Date, days: number): Date => new Date(from.getTime() + days * DAY_MS);

const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'tool.outcome', $4, $5, $6, 'test', 'system')`;
// The row writeLesson inserts for a fix seen in three tasks.
const LESSON_SQL = `INSERT INTO brain.lesson (id, user_id, tool, program, subcommand, shape_key,
    error_class, kind, fix, state, tasks_seen, worked, failed, first_seen, last_seen, clean_evidence)
  VALUES ($1, $2, 'shell', 'git', 'clone', $3, 'exit:128', 'fix', '{"added":["c"]}', 'strong',
    15, 15, 8, $4, $5, true)`;
const EVIDENCE_SQL = `INSERT INTO brain.lesson_evidence
    (id, user_id, lesson_id, task_id, event_id, outcome, occurred_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7)`;

describe.skipIf(!hasDb)('brain tuner (requires DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const [tuned, idle, off] = [unique(), unique(), unique()];
  const agent = unique();
  const job = (at: Date) => runBrainJob(pool, { logger, now: () => at });
  const asWriter = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const rows = (user: string, table: string) =>
    asWriter(user, async (c) => (await c.query(`SELECT * FROM brain.${table}`)).rows);

  /** Three observed tasks, then 20 followed uses (12 worked, 8 failed, never two failures in a row). */
  async function seedLesson(user: string) {
    const lessonId = unique();
    const outcomes = [
      ...['observed', 'observed', 'observed'],
      ...Array.from({ length: 16 }, (_, i) =>
        i % 2 === 0 ? 'followed_worked' : 'followed_failed',
      ),
      ...Array.from({ length: 4 }, () => 'followed_worked'),
    ];
    const when = (i: number) => ago(40 - i);
    await asWriter(user, async (c) => {
      await c.query(LESSON_SQL, [lessonId, user, keyAt(FAIL, 'shape'), when(0), when(22)]);
      for (const [i, outcome] of outcomes.entries()) {
        const at = when(i);
        const params = [unique(), user, lessonId, unique(), ulid(at.getTime()), outcome, at];
        await c.query(EVIDENCE_SQL, params);
      }
    });
  }

  /** Two later clones that fail in new tasks, so the replay has something to serve. */
  async function seedFailures(user: string) {
    await withUserContext(pool, user, async (c) => {
      for (const day of [2, 1]) {
        const task = unique();
        const payload = toolOutcomePayloadSchema.parse({
          ...{ taskId: task, agentId: agent, toolRef: 'shell', action: 'run', requestId: unique() },
          ...{ callShape: FAIL, status: 'error', errorClass: 'exit:128', taint: [] },
        });
        await c.query(EVENT_SQL, [ulid(ago(day).getTime()), agent, task, payload, ago(day), user]);
      }
    });
  }

  const setMode = (user: string, mode: string) =>
    asWriter(user, (c) =>
      c.query('INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, NULL, $2)', [
        user,
        mode,
      ]),
    );

  const sources = { lessons: [], paused: pausedGroups([]), outcomes: [] };
  const run = (userId: string) => ({ userId, now: NOW, nextId: () => ulid() });

  const cursor = ulid(ago(300).getTime());

  // Rows first, modes last: a concurrent job lists a user only once it has a mode.
  beforeAll(async () => {
    await seedLesson(tuned);
    await seedFailures(tuned);
    await asWriter(idle, (c) =>
      c.query(
        'INSERT INTO brain.job_state (user_id, last_event_id, learn_from) VALUES ($1, $2, $3)',
        [...[idle, cursor], ago(200)],
      ),
    );
    await setMode(tuned, 'on');
    await setMode(idle, 'shadow');
    await setMode(off, 'off');
  });

  afterAll(async () => {
    for (const user of [tuned, idle, off]) {
      await asWriter(user, async (c) => {
        for (const t of TABLES) await c.query(`DELETE FROM brain.${t}`);
      });
    }
    await pool.end();
  });

  it('tunes one step from the job, logs the change and keeps the cursor', async () => {
    await job(NOW);
    // Another suite's run over every user may have reviewed this one first, half an hour earlier.
    const [state] = await rows(tuned, 'job_state');
    const reviewed = state?.['last_tuned_at'] as Date;
    expect(reviewed.getTime()).toBeLessThanOrEqual(NOW.getTime());
    expect(state?.['last_event_id']).not.toBeNull();
    expect(await rows(tuned, 'threshold_change')).toMatchObject([
      {
        ...{ name: 'activationTasks', old_value: 2, new_value: 3, kind: 'tuned', at: reviewed },
        reason: 'followed lessons worked 12/20 (target 8/10): raised activationTasks 2 -> 3',
      },
    ]);
    expect(await rows(tuned, 'threshold')).toMatchObject([
      {
        name: 'activationTasks',
        value: 3,
        floor: 2,
        ceiling: 5,
        locked: false,
        updated_at: reviewed,
      },
    ]);
  });

  it('reviews again only once 7 days have passed since the last review', async () => {
    const [state] = await rows(tuned, 'job_state');
    const reviewed = state?.['last_tuned_at'] as Date;
    const tune = (now: Date) =>
      asWriter(tuned, (c) => tuneUser(c, { ...run(tuned), now }, sources, logger));
    await tune(after(reviewed, 6));
    expect((await rows(tuned, 'job_state'))[0]).toMatchObject({ last_tuned_at: reviewed });
    await tune(after(reviewed, 7));
    expect((await rows(tuned, 'job_state'))[0]).toMatchObject({
      last_tuned_at: after(reviewed, 7),
      last_event_id: state?.['last_event_id'],
    });
    // Nothing to replay: the proposed step serves nothing, so it is vetoed and nothing is written.
    expect(await rows(tuned, 'threshold_change')).toHaveLength(1);
  });

  it('marks a review without clobbering the cursor or learn_from, and moves nothing under 20 uses', async () => {
    await job(NOW);
    const states = await rows(idle, 'job_state');
    expect(states).toMatchObject([{ last_event_id: cursor, learn_from: ago(200) }]);
    expect(states[0]?.['last_tuned_at']).toBeInstanceOf(Date);
    expect(await rows(idle, 'threshold_change')).toEqual([]);
  });

  it('skips a user whose mode is off', async () => {
    await asWriter(off, (c) => tuneUser(c, run(off), sources, logger));
    expect(await rows(off, 'job_state')).toEqual([]);
  });

  it('logs a failure and leaves the transaction usable', async () => {
    const error = vi.spyOn(logger, 'error');
    const after = await withUserContext(pool, off, async (c) => {
      await c.query('SET LOCAL ROLE memory_engine_reader');
      await tuneUser(c, run(off), sources, logger);
      return (await c.query<{ ok: number }>('SELECT 1 AS ok')).rows;
    });
    expect(after).toEqual([{ ok: 1 }]);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'brain.tuner.failed', userId: off }),
      'brain tuner failed',
    );
  });
});
