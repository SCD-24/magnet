import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ApplicationFailure } from '@temporalio/workflow';
import { WORKER_FAILURE_TYPES } from '@magnet/runtime-contracts';
import type { RunAgentStepInput } from '@magnet/runtime-contracts';
import { createActivities } from '../../../agent-worker/src/activities/index.js';
import type { GenerateResult } from '../../../agent-worker/src/activities/index.js';
import { useRes } from '../../../agent-worker/src/activities/step-harness.js';
import { SERVER_TIMEOUT_MS, temporalEnabled } from '../__fixtures__/temporal.js';
import { type Harness, startHarness } from './task-workflow-harness.js';

describe.skipIf(!temporalEnabled)('taskWorkflow with the real agent-worker step', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  }, SERVER_TIMEOUT_MS);
  afterAll(async () => {
    await h.close();
  }, SERVER_TIMEOUT_MS);
  beforeEach(() => {
    h.calls.length = 0;
    h.events.length = 0;
    h.step.inputs.length = 0;
  });

  const ULID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const IDS = { userId: ULID, agentId: ULID, taskId: ULID, threadId: ULID };
  type Pg = Parameters<typeof createActivities>[0]['pool'];
  const priced = (stopReason: string, cost: number): GenerateResult => ({
    ...(stopReason === 'tool_use' ? useRes('nope') : { text: 'done', blocks: [] }),
    model: 'm',
    provider: 'p',
    inputTokens: 1,
    outputTokens: 1,
    stopReason,
    costUsdMicros: BigInt(cost),
    pricingKnown: true,
  });
  /** A pool whose queries are recorded; `budgetRow` answers the budget/spend query. */
  const fakePool = (budgetRow?: Record<string, string | null>) => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const client = {
      query: (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        let rows: unknown[] = [];
        if (sql.includes('agent_period_spend')) rows = budgetRow ? [budgetRow] : [];
        if (sql.includes('INSERT INTO history.interaction_turn')) rows = [{ role: 'agent' }];
        return Promise.resolve({ rows });
      },
      release: () => undefined,
    };
    return { pool: { connect: () => Promise.resolve(client) } as unknown as Pg, queries };
  };
  /** Sum of the costUsdMicros of every step.model_call row the fake pool saw inserted. */
  const recordedSpend = (queries: { sql: string; params: unknown[] }[]): number => {
    let sum = 0;
    for (const { sql, params } of queries) {
      if (!sql.includes('INSERT INTO event_log.event')) continue;
      for (const p of params) {
        if (typeof p !== 'string' || !p.startsWith('{') || !p.includes('"inputTokens"')) continue;
        sum += (JSON.parse(p) as { costUsdMicros?: number }).costUsdMicros ?? 0;
      }
    }
    return sum;
  };

  it(
    'records every paid provider call across a retried attempt',
    async () => {
      const { pool, queries } = fakePool();
      let calls = 0;
      const paid: number[] = [];
      const acts = createActivities({
        pool,
        model: {
          generate: () => {
            calls += 1;
            if (calls === 3) return Promise.reject(new Error('provider down'));
            const res = calls <= 2 ? priced('tool_use', 100) : priced('end_turn', 70);
            paid.push(Number(res.costUsdMicros));
            return Promise.resolve(res);
          },
        },
      });
      h.step.impl = (i) => acts.runAgentStep({ ...(i as RunAgentStepInput), ...IDS });
      expect(await h.run(false)).toEqual({ replyEventId: expect.any(String) });
      expect(h.step.inputs).toHaveLength(2);
      expect(calls).toBe(4);
      expect(recordedSpend(queries)).toBe(paid.reduce((a, b) => a + b, 0));
      expect(recordedSpend(queries)).toBe(270);
    },
    SERVER_TIMEOUT_MS,
  );

  it(
    'fails the task with AgentBudgetExceeded and its period when the limit is reached',
    async () => {
      const row = { daily: '100', monthly: null, today: '100', month: '100' };
      const { pool } = fakePool(row);
      const acts = createActivities({
        pool,
        model: { generate: () => Promise.reject(new Error('must not be called')) },
      });
      h.step.impl = (i) => acts.runAgentStep({ ...(i as RunAgentStepInput), ...IDS });
      const err: unknown = await h.run(false).then(
        () => undefined,
        (e: unknown) => e,
      );
      const activity = (err as { cause?: { cause?: unknown } }).cause;
      const failure = activity?.cause as ApplicationFailure | undefined;
      expect(failure?.type).toBe(WORKER_FAILURE_TYPES.agentBudgetExceeded);
      expect(failure?.details).toEqual([{ period: 'daily', limit: 100, spent: 100 }]);
      expect(h.step.inputs).toHaveLength(1);
      expect(h.events.at(-1)?.type).toBe('task.failed');
    },
    SERVER_TIMEOUT_MS,
  );
});
