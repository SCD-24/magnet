import { afterAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { createActivities } from './index.js';
import { input } from './step-input-fixture.js';

const dbUrl = process.env['DATABASE_URL'] ?? '';

describe.skipIf(!process.env['DATABASE_URL'])('runAgentStep (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => {
    void c.query('SET ROLE agent_worker_writer');
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  const count = (userId: string, sql: string, taskId: string): Promise<number> =>
    withUserContext(admin, userId, async (c) => (await c.query(sql, [taskId])).rowCount ?? 0);

  it('persists once and is idempotent on retry without re-calling the model', async () => {
    const [userId, agentId, threadId, taskId] = [ulid(), ulid(), ulid(), ulid()] as const;
    const generate = vi.fn(() =>
      Promise.resolve({ text: 'hello', model: 'm', inputTokens: 1, outputTokens: 2 }),
    );
    const acts = createActivities({ model: { generate }, pool: worker });
    const step = { ...input, userId, agentId, threadId, taskId };
    const turnsSql = 'SELECT 1 FROM history.interaction_turn WHERE task_id = $1';
    const eventsSql = 'SELECT 1 FROM event_log.event WHERE task_id = $1';

    const first = await acts.runAgentStep(step);
    expect(await count(userId, turnsSql, taskId)).toBe(2);
    expect(await count(userId, eventsSql, taskId)).toBe(2);

    const second = await acts.runAgentStep(step);
    expect(second).toEqual(first);
    expect(generate).toHaveBeenCalledTimes(1);
    expect(await count(userId, eventsSql, taskId)).toBe(2);
  });

  it('stores the turn taint and origin as the worker role, for a later reader', async () => {
    const [userId, agentId, threadId, taskId] = [ulid(), ulid(), ulid(), ulid()] as const;
    const generate = vi.fn(() =>
      Promise.resolve({ text: 'hello', model: 'm', inputTokens: 1, outputTokens: 2 }),
    );
    const origin = [
      { host: 'a.example', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web__fetch' },
    ];
    const acts = createActivities({ model: { generate }, pool: worker });
    await acts.runAgentStep({
      ...{ ...input, userId, agentId, threadId, taskId },
      ...{ taint: ['web'], origin },
    });
    const rows = await withUserContext(admin, userId, async (c) => {
      const sql = 'SELECT role, taint, origin FROM history.interaction_turn WHERE task_id = $1';
      return (await c.query(`${sql} ORDER BY role`, [taskId])).rows;
    });
    expect(rows).toEqual([
      { role: 'agent', taint: ['web'], origin },
      { role: 'user', taint: ['web'], origin },
    ]);
  });

  it('records the summed cost and pricing flag on the step.model_call event row', async () => {
    const [userId, agentId, threadId, taskId] = [ulid(), ulid(), ulid(), ulid()] as const;
    const generate = vi.fn(() =>
      Promise.resolve({
        text: 'hello',
        model: 'm',
        inputTokens: 1,
        outputTokens: 2,
        costUsdMicros: 10_500_000n,
        pricingKnown: true,
      }),
    );
    const acts = createActivities({ model: { generate }, pool: worker });
    await acts.runAgentStep({ ...input, userId, agentId, threadId, taskId });
    const rows = await withUserContext(
      admin,
      userId,
      async (c) =>
        (
          await c.query<{ payload: Record<string, unknown> }>(
            "SELECT payload FROM event_log.event WHERE task_id = $1 AND type = 'step.model_call'",
            [taskId],
          )
        ).rows,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ costUsdMicros: 10_500_000, pricingKnown: true });
  });
});
