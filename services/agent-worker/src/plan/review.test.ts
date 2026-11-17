import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { executePlan } from './executor.js';
import { PLAN_ROLE_SQL } from './queries.js';
import { requestReview, REVIEW_ID_MISSING_TEXT } from './review.js';
import type { ReviewStep } from './review.js';

const pool = {} as pg.Pool;
const PLAN = '01J0000000000000000000000A';
const REVIEW = '01J0000000000000000000000B';
const COMMIT = 'a'.repeat(40);
const CONTEXT = 'look-at-the-parser-first';
const ORIGIN = [{ host: 'example.org', firstSeen: '2026-01-01T00:00:00.000Z', via: 'web' }];
const step = (extra: Partial<ReviewStep> = {}): ReviewStep => ({
  ...{ pool, userId: 'u1', agentId: 'a1', taskId: 't1' },
  ...extra,
});
const use = { toolUseId: 'tu1', input: { plan: PLAN, commit: COMMIT, context: CONTEXT } };
/** The query mock answers the role statement, then the function result. */
const answer = (result: Record<string, unknown>) =>
  mocks.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ result }] });

describe('requestReview', () => {
  beforeEach(() => vi.resetAllMocks());

  it('files the request and returns the spawn call of its reviewer', async () => {
    answer({ review_id: REVIEW, plan: { id: PLAN } });
    const s = step({ taint: ['web'], origin: ORIGIN });
    const out = await requestReview(s, use, executePlan);
    expect(out).toEqual({
      spawn: {
        ...{ toolUseId: 'tu1', requestId: REVIEW, input: {}, taint: ['web'], origin: ORIGIN },
        review: { reviewId: REVIEW },
      },
    });
    expect(s.executed).toBe(true);
    expect(mocks.query).toHaveBeenNthCalledWith(1, PLAN_ROLE_SQL);
    const [sql, params] = mocks.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('runtime.plan_request_review(');
    expect(params).toEqual(['t1', JSON.stringify(use.input), true]);
  });

  it('stores the context through the function and keeps it out of the spawn call', async () => {
    answer({ review_id: REVIEW });
    const out = await requestReview(step(), use, executePlan);
    const [, params] = mocks.query.mock.calls[1] as [string, unknown[]];
    expect(JSON.parse(params[1] as string)).toMatchObject({ context: CONTEXT });
    expect(JSON.stringify(out)).not.toContain(CONTEXT);
    expect(out).toMatchObject({ spawn: { input: {}, taint: [] } });
    expect(out).not.toHaveProperty('spawn.origin');
  });

  it('answers a store refusal with its text and no spawn', async () => {
    const refusal = Object.assign(new Error('plan_review_running'), { code: 'P0001' });
    mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(refusal);
    const s = step();
    const out = await requestReview(s, use, executePlan);
    expect(out).not.toHaveProperty('spawn');
    expect(out).toMatchObject({ result: { toolUseId: 'tu1', isError: true } });
    const content = 'result' in out ? out.result.content : '';
    expect(content).toMatch(/^plan_refused: plan_review_running \(.+\)$/);
    expect(s.executed).toBeUndefined();
  });

  it('answers the spawn refusal of the step without a query', async () => {
    const s = step({ spawnRefusal: 'budget_exhausted: no sub-agent can be started' });
    const out = await requestReview(s, use, executePlan);
    expect(out).toEqual({
      result: {
        ...{ type: 'tool_result', toolUseId: 'tu1', isError: true },
        content: 'budget_exhausted: no sub-agent can be started',
      },
    });
    expect(mocks.query).not.toHaveBeenCalled();
    expect(s.executed).toBeUndefined();
  });

  it('starts no reviewer when the store answers no review id', async () => {
    answer({ plan: { id: PLAN } });
    const s = step();
    const out = await requestReview(s, use, executePlan);
    expect(out).toMatchObject({ result: { content: REVIEW_ID_MISSING_TEXT, isError: true } });
    expect(s.executed).toBe(true);
  });
});
