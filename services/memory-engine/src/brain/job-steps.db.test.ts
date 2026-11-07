import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
import { toolOutcomePayloadSchema } from '../../../../packages/runtime-contracts/src/tool-outcome.js';
import { unique } from '../context-harness.js';
import { runBrainJob } from './job.js';
import type { CallShape } from './keys.js';
import { readServedOn } from './signals-read.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = new Date('2026-06-01T00:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const logger = createLogger('memory-engine-test', 'silent');
const FAIL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const FIXED: CallShape = { ...FAIL, names: ['c', 'url'] };
const BRAIN_TABLES = ['setting', 'job_state', 'base_rate', 'lesson', 'lesson_evidence', 'served'];
const at = (day: number, hour: number): Date =>
  new Date(NOW.getTime() - day * DAY_MS + hour * HOUR_MS);

const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, 'tool.outcome', $4, $5, $6, 'test', 'system')`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage, mode,
    analogy, served_at) VALUES ($1, $2, $3, $4, $5, 'before_call', 'on', $6, $7)`;

describe.skipIf(!hasDb)('brain served analogy rows (requires DATABASE_URL)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const user = unique();
  const agent = unique();
  const job = () => runBrainJob(pool, { logger, now: () => NOW });
  const asWriter = <T>(fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(pool, user, async (c) => {
      await c.query('SET LOCAL ROLE brain_writer');
      return fn(c);
    });
  const rows = (table: string) =>
    asWriter(async (c) => (await c.query(`SELECT * FROM brain.${table}`)).rows);
  const call = (task: string, shape: CallShape, ok: boolean, when: Date) =>
    withUserContext(pool, user, async (c) => {
      const payload = toolOutcomePayloadSchema.parse({
        ...{ taskId: task, agentId: agent, toolRef: 'shell', action: 'run', requestId: unique() },
        ...{ callShape: shape, status: ok ? 'ok' : 'error', errorClass: ok ? 'ok' : 'exit:128' },
        taint: [],
      });
      await c.query(EVENT_SQL, [ulid(when.getTime()), agent, task, payload, when, user]);
    });
  const serve = (task: string, lessonId: unknown, analogy: boolean) =>
    asWriter((c) =>
      c.query(SERVED_SQL, [unique(), user, agent, task, lessonId, analogy, at(2, 0)]),
    );

  afterAll(async () => {
    await asWriter(async (c) => {
      for (const t of [...BRAIN_TABLES].reverse()) await c.query(`DELETE FROM brain.${t}`);
    });
    await pool.end();
  });

  it('leaves an analogy row unscored and out of the correctness signals', async () => {
    for (let i = 0; i < 10; i++) await call(unique(), FAIL, true, at(10, i));
    for (let i = 0; i < 6; i++) await call(unique(), FAIL, true, at(12, i));
    for (const [day, task] of [
      [5, unique()],
      [4, unique()],
      [3, unique()],
    ] as const) {
      await call(task, FAIL, false, at(day, 0));
      if (day > 3) await call(task, FIXED, true, at(day, 1));
    }
    await asWriter((c) =>
      c.query("INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, NULL, 'on')", [
        user,
      ]),
    );
    await job();
    const fix = (await rows('lesson')).find((l) => l['kind'] === 'fix');
    expect(fix?.['state']).toBe('active');
    const [analogyTask, plainTask] = [unique(), unique()];
    await call(analogyTask, FAIL, false, at(3, 0));
    await serve(analogyTask, fix?.['id'], true);
    await serve(plainTask, fix?.['id'], false);
    await call(analogyTask, FIXED, false, at(2, 1));
    await job();

    const served = await rows('served');
    const analogyRow = served.find((r) => r['analogy'] === true);
    expect(analogyRow?.['task_id']).toBe(analogyTask);
    expect(analogyRow?.['followed']).toBeNull();
    const after = (await rows('lesson')).find((l) => l['id'] === fix?.['id']);
    expect(after?.['failed']).toBe(fix?.['failed']);
    expect(after?.['state']).toBe('active');

    const read = await asWriter((c) => readServedOn(c, { userId: user, now: NOW, nextId: unique }));
    expect(read.map((r) => r.taskId)).toEqual([plainTask]);
  });
});
