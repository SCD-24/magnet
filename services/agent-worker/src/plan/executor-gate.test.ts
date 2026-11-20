import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { runPlanCall } from './executor.js';
import type { PlanStep } from './executor.js';
import { refusalText } from './render.js';

const PLAN = '01J0000000000000000000000A';
const RUN = '01J0000000000000000000000B';
const open = { toolId: 'code_host', action: 'open', devRole: 'open_pr' };
const step = (extra: Partial<PlanStep> = {}): PlanStep => ({
  ...{ pool: {} as pg.Pool, userId: 'u1', agentId: 'a1', taskId: 't1', tools: [open] },
  ...extra,
});
const use = (input: Record<string, unknown>) => ({
  ...{ toolUseId: 'tu1', modelName: 'plan__ship', action: 'ship', input },
});
const answer = (result: Record<string, unknown>) =>
  mocks.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ result }] });
const call = (n: number) => mocks.query.mock.calls[n] as [string, string[]];

describe('ship through the gate run', () => {
  beforeEach(() => vi.resetAllMocks());

  it('asks the runtime for the gate and ends as a plan-run spawn call', async () => {
    answer({ mode: 'runtime', run_id: RUN });
    const out = await runPlanCall(step({ nativeDevelopment: true }), use({ plan: PLAN }));
    expect(out).toMatchObject({ spawn: { requestId: RUN, input: {}, planRun: { runId: RUN } } });
    expect(call(1)[0]).toContain('runtime.plan_gate_request(');
    expect(JSON.parse(call(1)[1][1])).toEqual({ plan: PLAN, has_pr_tool: true });
  });

  it('keeps plan_ship for a ship that carries a result', async () => {
    answer({ plan: { status: 'shipped' } });
    mocks.query.mockResolvedValueOnce({ rows: [{ result: { left: [] } }] });
    await runPlanCall(step({ nativeDevelopment: true }), use({ plan: PLAN, result: {} }));
    expect(call(1)[0]).toContain('runtime.plan_ship(');
  });

  it('keeps plan_ship for a ship without result when the flag is off', async () => {
    answer({ mode: 'local', plan: { status: 'ready_to_ship' } });
    const out = await runPlanCall(step(), use({ plan: PLAN }));
    expect(out).toHaveProperty('result');
    expect(call(1)[0]).toContain('runtime.plan_ship(');
  });

  it('surfaces a refused gate request as the refusal text', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    mocks.query.mockRejectedValueOnce(
      Object.assign(new Error('plan_repo_path'), { code: 'P0001' }),
    );
    const out = await runPlanCall(step({ nativeDevelopment: true }), use({ plan: PLAN }));
    expect(out).toMatchObject({
      result: { isError: true, content: refusalText('plan_repo_path') },
    });
  });
});
