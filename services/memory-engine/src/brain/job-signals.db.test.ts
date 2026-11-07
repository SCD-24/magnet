import { withUserContext } from '@magnet/db';
import { createLogger } from '@magnet/service-kit';
import pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, describe, expect, it } from 'vitest';
// Payloads come from the producers' schemas; approval.decided mirrors policy-guard api/approval.rs.
import { taskFeedbackPayloadSchema } from '../../../../packages/runtime-contracts/src/task-feedback.js';
import { toolOutcomePayloadSchema } from '../../../../packages/runtime-contracts/src/tool-outcome.js';
import { unique } from '../context-harness.js';
import { runBrainJob } from './job.js';
import type { CallShape } from './keys.js';

const hasDb = Boolean(process.env.DATABASE_URL);
const NOW = new Date('2026-06-01T00:00:00Z');
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const logger = createLogger('memory-engine-test', 'silent');
const FAIL: CallShape = { tool: 'shell', program: 'git', subcommand: 'clone', names: ['url'] };
const FIXED: CallShape = { ...FAIL, names: ['c', 'url'] };
const PYTEST: CallShape = { tool: 'shell', program: 'pytest', names: ['path'] };
const BRAIN_TABLES = ['setting', 'job_state', 'base_rate', 'lesson', 'lesson_evidence', 'served'];
const at = (day: number, hour: number): Date =>
  new Date(NOW.getTime() - day * DAY_MS + hour * HOUR_MS);

const EVENT_SQL = `INSERT INTO event_log.event
    (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, $4, $5, $6, $7, 'test', 'system')`;
const SERVED_SQL = `INSERT INTO brain.served (id, user_id, agent_id, task_id, lesson_id, stage, mode,
    served_at) VALUES ($1, $2, $3, $4, $5, 'before_call', 'on', $6)`;

interface Event {
  type: string;
  task: string;
  payload: unknown;
  at: Date;
}

const outcome = (
  agentId: string,
  task: string,
  shape: CallShape,
  ok: boolean,
  when: Date,
): Event => ({
  ...{ type: 'tool.outcome', task, at: when },
  payload: toolOutcomePayloadSchema.parse({
    ...{ taskId: task, agentId, toolRef: 'shell', action: 'run', requestId: unique() },
    ...{
      callShape: shape,
      status: ok ? 'ok' : 'error',
      errorClass: ok ? 'ok' : 'exit:128',
      taint: [],
    },
  }),
});

describe.skipIf(!hasDb)('brain job correctness signals (requires DATABASE_URL)', () => {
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
  const seed = (events: readonly Event[]) =>
    withUserContext(pool, user, async (c) => {
      for (const e of events) {
        const params = [ulid(e.at.getTime()), agent, e.task, e.type, e.payload, e.at, user];
        await c.query(EVENT_SQL, params);
      }
    });

  afterAll(async () => {
    await asWriter(async (c) => {
      for (const t of [...BRAIN_TABLES].reverse()) await c.query(`DELETE FROM brain.${t}`);
    });
    await pool.end();
  });

  it('demotes a lesson served into tasks the user corrected, once, and not again on re-run', async () => {
    const [first, second, dead] = [unique(), unique(), unique()];
    const good = Array.from({ length: 6 }, (_, i) =>
      outcome(agent, unique(), FAIL, true, at(12, i)),
    );
    await seed([
      ...Array.from({ length: 10 }, (_, i) => outcome(agent, unique(), FAIL, true, at(10, i))),
      ...good,
      ...[
        outcome(agent, first, FAIL, false, at(5, 0)),
        outcome(agent, first, FIXED, true, at(5, 1)),
      ],
      ...[
        outcome(agent, second, FAIL, false, at(4, 0)),
        outcome(agent, second, FIXED, true, at(4, 1)),
      ],
      outcome(agent, dead, FAIL, false, at(3, 0)),
    ]);
    await asWriter((c) =>
      c.query("INSERT INTO brain.setting (user_id, agent_id, mode) VALUES ($1, NULL, 'on')", [
        user,
      ]),
    );
    await job();
    const fixOf = async () => (await rows('lesson')).find((l) => l['kind'] === 'fix');
    const fix = await fixOf();
    expect(fix?.['state']).toBe('active');
    const served = [unique(), unique(), unique(), unique(), unique()];
    await asWriter(async (c) => {
      for (const task of served)
        await c.query(SERVED_SQL, [unique(), user, agent, task, fix?.['id'], at(2, 0)]);
    });
    const feedback = (task: string) =>
      taskFeedbackPayloadSchema.parse({
        taskId: task,
        threadId: unique(),
        agentId: agent,
        verdict: 'down',
      });
    const denial = {
      ...{ approval_id: unique(), approved: false, decided_by: user, request_id: unique() },
      ...{ action_hash: 'ab'.repeat(32), risk_class: 'write_reversible' },
    };
    await seed([
      { type: 'task.feedback', task: served[0]!, payload: feedback(served[0]!), at: at(2, 1) },
      { type: 'task.feedback', task: served[1]!, payload: feedback(served[1]!), at: at(2, 2) },
      { type: 'approval.decided', task: served[2]!, payload: denial, at: at(2, 3) },
      outcome(agent, served[3]!, PYTEST, false, at(2, 4)),
    ]);
    await job();
    expect((await fixOf())?.['state']).toBe('candidate');
    const corrected = (await rows('lesson_evidence')).filter((e) => e['outcome'] === 'corrected');
    expect(corrected).toMatchObject([{ lesson_id: fix?.['id'], task_id: served[3] }]);
    const before = JSON.stringify([await fixOf(), (await rows('lesson_evidence')).length]);
    await job();
    expect(JSON.stringify([await fixOf(), (await rows('lesson_evidence')).length])).toBe(before);
  });
});
