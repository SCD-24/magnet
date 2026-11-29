import { withUserContext } from '@magnet/db';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type { PrepareSubAgentInput } from '@magnet/runtime-contracts';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ulid } from 'ulid';
import { prepareSubAgent } from './sub-agent.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;
const DECIDED = {
  ...{ provider: 'anthropic', model: 'haiku', tier: 'fast', source: 'decision' },
  ...{ confidence: 0.75, decisionMs: 41, decisionInputTokens: 30, decisionOutputTokens: 4 },
  ...{ decisionCostUsdMicros: 12n, decisionPricingKnown: true },
};

describe.skipIf(!DATABASE_URL)('sub-agent model routing against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const userId = ulid();
  const agentId = ulid();
  const routeModel = vi.fn(() => Promise.resolve(DECIDED));
  const prepare = prepareSubAgent({
    pool: runtime,
    agents: {
      getAgent: () =>
        Promise.resolve({
          ...{ tools: [{ toolId: 'web', version: 1, actions: ['read'] }], definitionVersion: '1' },
          ...{ modelProvider: 'anthropic', modelId: 'sonnet' },
        }),
    },
    guard: { proposeAction: () => Promise.resolve(ALLOW) },
    newId: ulid,
    limits: { maxConcurrent: 20, maxDepth: 2, maxTotal: 50 },
    modelGateway: { routeModel },
  });

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `route-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
      await c.query(
        `INSERT INTO runtime.user_model_routing (user_id, tiers, decider_source, decider_provider, decider_model)
         VALUES ($1, $2, 'chat', 'openai', 'mini')`,
        [userId, JSON.stringify({ fast: { provider: 'anthropic', model: 'haiku' } })],
      );
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const rootTask = async (): Promise<string> => {
    const id = ulid();
    await withUserContext(runtime, userId, (c) =>
      c.query(
        `INSERT INTO runtime.task
           (id, owner_agent_id, goal, status, workflow_id, user_id, mode, delegation_depth,
            source_event_id, requested_by, hop, correlation_id)
         VALUES ($1, $2, 'Respond to a message', 'running', $3, $4, 'normal', 0, $5, 'user', 0, NULL)`,
        [id, agentId, `task-${id}`, userId, ulid()],
      ),
    );
    return id;
  };

  const request = (taskId: string, requestId: string): PrepareSubAgentInput => ({
    ...{ userId, taskId, parentAgentId: agentId, definitionVersion: '1', requestId },
    input: {
      ...{ name: 'researcher', brief: 'do the work', complexity: 'low' },
      ...{ tools: [{ tool_id: 'web', actions: ['read'] }], skills: [] },
    },
  });

  const read = <T extends pg.QueryResultRow>(sql: string, params: unknown[]) =>
    withUserContext(admin, userId, async (c) => (await c.query<T>(sql, params)).rows);

  it(
    'stores the routed model, records the decision once, and caps a nested spawn by its stored pair',
    async () => {
      const root = await rootTask();
      const requestId = ulid();
      const first = await prepare(request(root, requestId));
      if (first.status !== 'started') throw new Error(JSON.stringify(first));
      expect(await prepare(request(root, requestId))).toMatchObject({ status: 'started' });
      expect(routeModel).toHaveBeenCalledTimes(1);
      expect(
        await read(
          `SELECT model_tier, model_provider, model_id, model_source, complexity_hint,
             decision_ms, decision_confidence FROM runtime.sub_agent WHERE id = $1`,
          [first.subAgentId],
        ),
      ).toEqual([
        {
          ...{ model_tier: 'fast', model_provider: 'anthropic', model_id: 'haiku' },
          ...{ model_source: 'decision', complexity_hint: 'low', decision_ms: 41 },
          decision_confidence: 0.75,
        },
      ]);
      const events = await read<{ agent_id: string; trust: string; payload: object }>(
        `SELECT agent_id, trust, payload FROM event_log.event
           WHERE task_id = $1 AND type = 'step.model_call'`,
        [root],
      );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ agent_id: agentId, trust: 'untrusted' });
      expect(events[0]?.payload).toMatchObject({ provider: 'openai', model: 'mini' });
      expect(events[0]?.payload).toMatchObject({ inputTokens: 30, costUsdMicros: 12 });

      await prepare(request(first.childTaskId, ulid()));
      expect(routeModel.mock.calls[1]).toEqual([
        expect.objectContaining({ parentProvider: 'anthropic', parentModel: 'haiku' }),
        expect.anything(),
      ]);
    },
    TIMEOUT_MS,
  );
});
