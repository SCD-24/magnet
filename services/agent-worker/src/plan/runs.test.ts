import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { PLAN_FAILED_TEXT, PLAN_ROLE_SQL, RUN_FUNCTIONS } from './queries.js';
import { requestRun, RUN_ID_MISSING_TEXT } from './runs.js';
import type { RunStep } from './runs.js';

const pool = {} as pg.Pool;
const PLAN = '01J0000000000000000000000A';
const RUN = '01J0000000000000000000000B';
const ORIGIN = [{ host: 'example.org', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web' }];
const step = (extra: Partial<RunStep> = {}): RunStep => ({
  ...{ pool, userId: 'u1', agentId: 'a1', taskId: 't1' },
  ...extra,
});
const use = (action = 'verify', input: Record<string, unknown> = { plan: PLAN }) => ({
  ...{ toolUseId: 'tu1', action, input },
});
/** The query mock answers the role statement, then the function result. */
const answer = (result: Record<string, unknown>) =>
  mocks.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ result }] });

describe('RUN_FUNCTIONS', () => {
  it('maps verify, checks and ship to their request functions', () => {
    expect(RUN_FUNCTIONS).toEqual({
      verify: 'plan_verify_request',
      checks: 'plan_checks_request',
      ship: 'plan_gate_request',
    });
  });
});

describe('requestRun', () => {
  beforeEach(() => vi.resetAllMocks());

  it('returns a spawn with an empty input and the mark for a runtime answer', async () => {
    answer({ mode: 'runtime', run_id: RUN });
    const s = step({ taint: ['web'], origin: ORIGIN });
    const out = await requestRun(s, use(), RUN_FUNCTIONS.verify);
    expect(out).toEqual({
      spawn: {
        ...{ toolUseId: 'tu1', requestId: RUN, input: {}, taint: ['web'], origin: ORIGIN },
        planRun: { runId: RUN },
      },
    });
    expect(s.executed).toBe(true);
    expect(mocks.query).toHaveBeenNthCalledWith(1, PLAN_ROLE_SQL);
    const [sql, params] = mocks.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('runtime.plan_verify_request(');
    expect(params).toEqual(['t1', JSON.stringify({ plan: PLAN }), true]);
  });

  it('returns a spawn for a bare run id, as plan_checks_request answers', async () => {
    answer({ run_id: RUN });
    const out = await requestRun(step(), use('checks'), RUN_FUNCTIONS.checks);
    expect(out).toMatchObject({ spawn: { requestId: RUN, input: {}, planRun: { runId: RUN } } });
    const [sql, params] = mocks.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('runtime.plan_checks_request(');
    expect(params[2]).toBe(false);
  });

  it('still returns the spawn when the spawn budget of the step is spent', async () => {
    answer({ mode: 'runtime', run_id: RUN });
    const s = step({ spawnRefusal: 'budget_exhausted: no sub-agent can be started' });
    const out = await requestRun(s, use(), RUN_FUNCTIONS.verify);
    expect(out).toMatchObject({ spawn: { planRun: { runId: RUN } } });
    expect(s.executed).toBe(true);
  });

  it('returns the function answer when it is neither a runtime answer nor a run id', async () => {
    answer({ mode: 'self' });
    const s = step();
    const out = await requestRun(s, use(), RUN_FUNCTIONS.verify);
    expect(out).toEqual({ answer: { mode: 'self' } });
    expect(s.executed).toBeUndefined();
  });

  it('answers a runtime mode without a run id as an error and starts no run', async () => {
    answer({ mode: 'runtime' });
    const s = step();
    const out = await requestRun(s, use(), RUN_FUNCTIONS.verify);
    expect(out).toEqual({ error: RUN_ID_MISSING_TEXT });
    expect(s.executed).toBeUndefined();
  });

  it('answers a store refusal with its refusal text and no spawn', async () => {
    const refusal = Object.assign(new Error('plan_run_active'), { code: 'P0001' });
    mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(refusal);
    const s = step();
    const out = await requestRun(s, use(), RUN_FUNCTIONS.verify);
    expect(out).not.toHaveProperty('spawn');
    expect(out).toMatchObject({
      error: expect.stringMatching(/^plan_refused: plan_run_active \(/),
    });
    expect(s.executed).toBeUndefined();
  });

  it('answers any other store failure as plan_failed, logged without arguments', async () => {
    const warn = vi.fn();
    mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('reset'));
    const out = await requestRun(step({ logger: { warn } }), use(), RUN_FUNCTIONS.verify);
    expect(out).toEqual({ error: PLAN_FAILED_TEXT });
    expect(warn).toHaveBeenCalledOnce();
  });

  it('refuses a repo_path that is no ~/ path without a query', async () => {
    const input = { plan: PLAN, repo_path: '/etc/app' };
    const out = await requestRun(step(), use('verify', input), RUN_FUNCTIONS.verify);
    expect(out).toMatchObject({ error: expect.stringContaining('repo_path must be a `~/` path') });
    expect(mocks.query).not.toHaveBeenCalled();
  });
});
