import { create } from '@bufbuild/protobuf';
import { ActionOutcomeSchema, Outcome } from '@magnet/guard-proto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { ulid } from 'ulid';
import { withUserContext } from '@magnet/db';
import { CancelledFailure } from '@temporalio/activity';
import type { GuardClient } from '../guard/client.js';
import { createActivities } from './index.js';
import { fake } from './step-computer-harness.js';
import { runToolUses } from './tools.js';
import type { ToolContext, ToolUseBlock } from './tools.js';
import { input } from './step-input-fixture.js';

// The worker-run executors reach platform services; the rows under test are written for real.
vi.mock('../routines/executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../routines/executor.js')>()),
  executeRoutines: vi.fn(() => Promise.resolve({ ok: true, result: { items: [] } })),
}));
vi.mock('../skills/executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skills/executor.js')>()),
  runSkillsCall: vi.fn((_step: unknown, use: { toolUseId: string }) =>
    Promise.resolve({
      result: { type: 'tool_result', toolUseId: use.toolUseId, content: 'skill', isError: false },
    }),
  ),
}));
vi.mock('../secrets/executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../secrets/executor.js')>()),
  runSecretsCall: vi.fn((_step: unknown, use: { toolUseId: string }) =>
    Promise.resolve({
      result: { type: 'tool_result', toolUseId: use.toolUseId, content: 'secret', isError: false },
    }),
  ),
}));
vi.mock('../rooms/executor.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../rooms/executor.js')>()),
  runRoomsCall: vi.fn((_step: unknown, use: { toolUseId: string }) =>
    Promise.resolve({
      result: { type: 'tool_result', toolUseId: use.toolUseId, content: 'room', isError: false },
    }),
  ),
}));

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

  it('saves no reply for a task the user cancel already recorded as cancelled', async () => {
    const [userId, agentId, threadId, taskId] = [ulid(), ulid(), ulid(), ulid()] as const;
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `cancel-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
      await c.query(
        `INSERT INTO runtime.task (id, owner_agent_id, goal, status, workflow_id, user_id, mode,
           delegation_depth, source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'g', 'cancelled', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
        [taskId, agentId, `task-${taskId}`, userId, ulid()],
      );
    });
    const generate = vi.fn(() =>
      Promise.resolve({ text: 'too late', model: 'm', inputTokens: 1, outputTokens: 2 }),
    );
    const acts = createActivities({ model: { generate }, pool: worker });
    const step = { ...input, userId, agentId, threadId, taskId };
    await expect(acts.runAgentStep(step)).rejects.toBeInstanceOf(CancelledFailure);
    const turnsSql = 'SELECT 1 FROM history.interaction_turn WHERE task_id = $1';
    expect(await count(userId, turnsSql, taskId)).toBe(0);
    const replySql = "SELECT 1 FROM event_log.event WHERE task_id = $1 AND type = 'agent.reply'";
    expect(await count(userId, replySql, taskId)).toBe(0);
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

describe.skipIf(!process.env['DATABASE_URL'])('tool.outcome recording (integration)', () => {
  const admin = new pg.Pool({ connectionString: dbUrl });
  const worker = new pg.Pool({ connectionString: dbUrl });
  worker.on('connect', (c) => {
    void c.query('SET ROLE agent_worker_writer');
  });
  afterAll(async () => {
    await worker.end();
    await admin.end();
  });

  const tool = (modelName: string, toolRef: string, toolId: string) => ({
    modelName,
    toolRef,
    toolId,
    version: 1,
    action: 'act',
    description: '',
    inputSchema: { type: 'object' },
    destination: 'dest',
    credentialHandle: '',
  });
  const tools = [
    tool('routines_list', 'routines@1', 'r'),
    tool('skills_read', 'skills@1', 's'),
    tool('secrets_get', 'secrets@1', 'x'),
    tool('rooms_post', 'rooms@1', 'm'),
    tool('web_fetch', 'web@1:fetch', 'w'),
    tool('computer_click', 'computer@1:click', 'c'),
  ];
  const uses = tools.map((t, i): ToolUseBlock => ({
    type: 'tool_use',
    id: `tu${i}`,
    name: t.modelName,
    input: {},
  }));

  it('appends one tool.outcome per worker-executed call and none for connector or computer calls', async () => {
    const [userId, agentId, taskId] = [ulid(), ulid(), ulid()] as const;
    const proposed = new Map<string, string>();
    const guard = {
      proposeAction: (req: { toolRef: string; requestId: string }) => {
        proposed.set(req.toolRef, req.requestId);
        return Promise.resolve(
          create(ActionOutcomeSchema, {
            outcome: Outcome.ALLOW,
            decisionId: 'd',
            executionToken: 't',
          }),
        );
      },
    } as unknown as GuardClient;
    const logger = { warn: vi.fn() };
    const ctx = {
      pool: worker,
      userId,
      agentId,
      taskId,
      definitionVersion: 'v1',
      tools,
      guardFor: () => guard,
      computer: fake('done').client,
      newRequestId: () => ulid(),
      gateEnforced: () => Promise.resolve(false),
      logger,
    } as unknown as ToolContext;

    const batch = await runToolUses(ctx, uses);

    expect(batch.results.map((r) => r.toolUseId)).toEqual(uses.map((u) => u.id));
    expect(batch.results.every((r) => !r.isError)).toBe(true);
    const rows = await withUserContext(
      admin,
      userId,
      async (c) =>
        (
          await c.query<{ ref: string; rid: string }>(
            "SELECT payload->>'toolRef' AS ref, payload->>'requestId' AS rid FROM event_log.event WHERE task_id = $1 AND type = 'tool.outcome' ORDER BY ref",
            [taskId],
          )
        ).rows,
    );
    const workerRefs = ['rooms@1', 'routines@1', 'secrets@1', 'skills@1'];
    expect(rows).toEqual(workerRefs.map((ref) => ({ ref, rid: proposed.get(ref) })));
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
