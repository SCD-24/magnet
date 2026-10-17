import { afterAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { MessageRole, TaskClass } from '@magnet/guard-proto';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { buildGenerateRequest, createActivities, MAX_TOKENS } from './index.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const input: RunAgentStepInput = {
  taskId: ID,
  userId: ID,
  agentId: ID,
  threadId: ID,
  userText: 'hi',
  instructions: 'be nice',
  modelClass: 'coordinator',
  tools: [],
  definitionVersion: '',
  context: {
    turns: [
      { role: 'user', text: 'a', createdAt: 'x' },
      { role: 'agent', text: 'b', createdAt: 'y' },
    ],
    memoryItems: [{ kind: 'fact', content: 'likes tea', scope: 'user' }],
  },
};

describe('buildGenerateRequest', () => {
  it('maps turns, system and task class', () => {
    const req = buildGenerateRequest(input);
    expect(req.messages.map((m) => m.role)).toEqual([
      MessageRole.USER,
      MessageRole.ASSISTANT,
      MessageRole.USER,
    ]);
    expect(req.system).toBe('be nice');
    expect(req.context).toBe('Known facts:\n- likes tea');
    expect(req.provider).toBe('');
    expect(req.model).toBe('');
    expect(req.taskClass).toBe(TaskClass.COORDINATOR);
    expect(req.maxTokens).toBe(MAX_TOKENS);
  });

  it('uses plain instructions and triage class', () => {
    const req = buildGenerateRequest({
      ...input,
      modelClass: 'triage',
      context: { turns: [], memoryItems: [] },
    });
    expect(req.system).toBe('be nice');
    expect(req.context).toBe('');
    expect(req.taskClass).toBe(TaskClass.TRIAGE);
  });

  it('passes the selected model through', () => {
    const req = buildGenerateRequest({ ...input, model: { provider: 'openai', id: 'gpt-x' } });
    expect(req.provider).toBe('openai');
    expect(req.model).toBe('gpt-x');
  });
});

describe('runAgentStep', () => {
  it('propagates model failure and writes nothing', async () => {
    const client = { query: () => Promise.resolve({ rows: [] }), release: () => undefined };
    const pool = { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
    const boom = new Error('model down');
    const acts = createActivities({
      model: { generate: () => Promise.reject(boom) },
      pool,
    });
    await expect(acts.runAgentStep(input)).rejects.toBe(boom);
  });
});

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
