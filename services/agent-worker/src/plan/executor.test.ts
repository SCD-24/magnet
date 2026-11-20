import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_UNAVAILABLE_TEXT } from '@magnet/api-contract/plan';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import {
  isPlanTool,
  PLAN_FAILED_TEXT,
  runPlanCall,
  SHIP_RESULT_AND_PR_TEXT,
  SELF_RUN_ONLY_NEEDS_RESULTS_TEXT,
  SELF_RUN_NEEDS_RESULTS_TEXT,
} from './executor.js';
import type { PlanStep } from './executor.js';
import { PLAN_ROLE_SQL } from './queries.js';

const pool = {} as pg.Pool;
const PLAN = '01J0000000000000000000000A';
const SECRET = 'do-not-log-this-text';
const step = (extra: Partial<PlanStep> = {}): PlanStep => ({
  ...{ pool, userId: 'u1', agentId: 'a1', taskId: 't1' },
  ...extra,
});
const use = (action: string, input: Record<string, unknown> = { plan: PLAN }) => ({
  ...{ toolUseId: 'tu1', modelName: `plan__${action}`, action, input },
});
/** Run a plan use that must end in a tool result, not in a spawn. */
async function planResult(...args: Parameters<typeof runPlanCall>) {
  const out = await runPlanCall(...args);
  if (!('result' in out)) throw new Error('expected a tool result');
  return out;
}
/** A pg-style error with a SQLSTATE. */
const pgError = (message: string, code?: string) => Object.assign(new Error(message), { code });
/** The query mock answers the role statement, then the function result. */
const answer = (result: Record<string, unknown>) =>
  mocks.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ result }] });

/** The query mock also answers plan_left, after the function. */
const answerLeft = (result: Record<string, unknown>, left: unknown[]) =>
  answer(result).mockResolvedValueOnce({ rows: [{ result: { left } }] });

/** Each action that is on, its input and the function it calls. */
const ON_CALLS: [string, Record<string, unknown>, string][] = [
  ['create', { repo: '~/app', request: 'r', goal: 'g' }, 'plan_create'],
  ['update', { plan: PLAN, goal: 'g' }, 'plan_update'],
  ['task', { plan: PLAN, op: 'start', ids: ['x'] }, 'plan_task_set'],
  [
    'verify',
    { plan: PLAN, scope: 'plan', commit: 'a'.repeat(40), checks: [] },
    'plan_record_checks',
  ],
  ['record_review', { verdict: 'pass', summary: 's', findings: [] }, 'plan_record_review'],
  ['finding', { plan: PLAN, op: 'resolve', ids: ['f1'], reason: 'r' }, 'plan_finding_set'],
  ['map', { plan: PLAN, op: 'read' }, 'plan_map'],
  ['ship', { plan: PLAN }, 'plan_ship'],
  ['state', { plan: PLAN, to: 'pause' }, 'plan_state'],
  ['note', { plan: PLAN, text: 'n' }, 'plan_note'],
  ['decision', { plan: PLAN, kind: 'test', text: 'd' }, 'plan_note'],
  ['show', { plan: PLAN }, 'plan_show'],
];

describe('runPlanCall', () => {
  beforeEach(() => vi.resetAllMocks());

  it('recognises the plan tool ref', () => {
    expect(isPlanTool('plan@1:show')).toBe(true);
    expect(isPlanTool('rooms@1:list')).toBe(false);
  });

  it.each(ON_CALLS)('runs %s as %s after the role statement', async (action, input, fn) => {
    answer({ ok: 1 });
    const { result } = await planResult(step({ taint: ['web'] }), use(action, input));
    expect(result.isError).toBe(false);
    expect(mocks.query).toHaveBeenNthCalledWith(1, PLAN_ROLE_SQL);
    const [sql, params] = mocks.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain(`runtime.${fn}(`);
    expect(params[0]).toBe('t1');
    // plan_show takes no taint flag; every write gets the round's taint.
    if (fn === 'plan_show') expect(params).toHaveLength(2);
    else expect(params[2]).toBe(true);
  });

  it('passes taint false when the round carries no taint label', async () => {
    answer({ ok: 1 });
    await planResult(step(), use('note', { plan: PLAN, text: 'n' }));
    expect((mocks.query.mock.calls[1] as [string, unknown[]])[1][2]).toBe(false);
  });

  it('passes the record_review input as the args, adding no review id', async () => {
    answer({ review_id: 'r1', verdict: 'pass', findings: 0 });
    const input = { verdict: 'pass', summary: 's', findings: [] };
    await planResult(step(), use('record_review', input));
    expect(JSON.parse((mocks.query.mock.calls[1] as [string, string[]])[1][1])).toEqual(input);
  });

  it.each([
    ['abandon', 'state', { plan: PLAN, to: 'abandon' }],
    ['ship with a result', 'ship', { plan: PLAN, result: {} }],
  ])('calls plan_left once after %s and carries its left', async (_, action, input) => {
    const left = [{ task: 't1', branch: 'sub/a', path: '~/.sub-agents/a', state: 'kept' }];
    answerLeft({ plan: { status: 'x' } }, left);
    const { result } = await planResult(step(), use(action, input));
    expect(result.isError).toBe(false);
    expect(mocks.query).toHaveBeenCalledTimes(3);
    const [sql, params] = mocks.query.mock.calls[2] as [string, string[]];
    expect(sql).toContain('runtime.plan_left(');
    expect(params).toEqual(['t1', JSON.stringify({ plan: PLAN })]);
    expect(result.content).toContain('"left":[{"task":"t1"');
    expect(result.content).toContain('nothing was deleted');
  });

  it('adds an empty left when plan_left finds none', async () => {
    answerLeft({ plan: {} }, []);
    const { result } = await planResult(step(), use('state', { plan: PLAN, to: 'abandon' }));
    expect(result.content).toContain('"left":[]');
    expect(result.content).not.toContain('nothing was deleted');
  });

  it.each([
    ['pause', 'state', { plan: PLAN, to: 'pause' }],
    ['resume', 'state', { plan: PLAN, to: 'resume' }],
    ['the first ship call', 'ship', { plan: PLAN }],
  ])('does not call plan_left after %s', async (_, action, input) => {
    answer({ plan: {} });
    await planResult(step(), use(action, input));
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  describe('the three ship forms', () => {
    const pr = { state: 'open', checks: 'pending' };
    const sqlOf = () => (mocks.query.mock.calls[1] as [string])[0];

    it.each([
      ['without result', { plan: PLAN }, 'plan_gate_request', 'spawn'],
      ['with result', { plan: PLAN, result: {} }, 'plan_ship', 'result'],
      ['with pr', { plan: PLAN, pr }, 'plan_pr_report', 'result'],
    ])('runs a ship %s as %s with NATIVE_DEVELOPMENT on', async (_, input, fn, kind) => {
      if (kind === 'spawn') answer({ mode: 'runtime', run_id: 'r1' });
      else answerLeft({ plan: {} }, []);
      const out = await runPlanCall(step({ nativeDevelopment: true }), use('ship', input));
      expect(kind in out).toBe(true);
      expect(sqlOf()).toContain(`runtime.${fn}(`);
    });

    it('answers a ship with both result and pr as a tool error, without a query', async () => {
      const input = { plan: PLAN, result: {}, pr };
      const { result } = await planResult(step({ nativeDevelopment: true }), use('ship', input));
      expect(result).toMatchObject({ content: SHIP_RESULT_AND_PR_TEXT, isError: true });
      expect(SHIP_RESULT_AND_PR_TEXT).toBe('invalid: give result or pr, not both');
      expect(mocks.query).not.toHaveBeenCalled();
    });

    it.each([[undefined], [['web']]])(
      'always passes taint true for a pr ship (%j)',
      async (taint) => {
        answer({ plan: { tainted: false }, pr, follow_up: 'on' });
        const s = step({ taint, nativeDevelopment: true });
        const { result } = await planResult(s, use('ship', { plan: PLAN, pr }));
        expect((mocks.query.mock.calls[1] as [string, unknown[]])[1][2]).toBe(true);
        expect(result.isError).toBe(false);
        expect(mocks.query).toHaveBeenCalledTimes(2);
        expect(s.executed).toBe(true);
      },
    );

    it('answers a pr ship on a plan without a pull request with the plan_no_pr hint', async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] });
      mocks.query.mockRejectedValueOnce(pgError('plan_no_pr', 'P0001'));
      const { result } = await planResult(step(), use('ship', { plan: PLAN, pr }));
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toMatch(/^plan_refused: plan_no_pr \(/);
    });
  });

  it('does not call plan_left after a refused abandon', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    mocks.query.mockRejectedValueOnce(pgError('plan_not_yours', 'P0001'));
    await planResult(step(), use('state', { plan: PLAN, to: 'abandon' }));
    expect(mocks.query).toHaveBeenCalledTimes(2);
  });

  it('fails the whole action when plan_left fails', async () => {
    answer({ plan: {} });
    mocks.query.mockRejectedValueOnce(pgError('plan_not_yours', 'P0001'));
    const s = step();
    const { result } = await planResult(s, use('state', { plan: PLAN, to: 'abandon' }));
    expect(result).toMatchObject({ isError: true });
    expect(s.executed).toBeUndefined();
  });

  it('answers checks as unavailable without a query while NATIVE_DEVELOPMENT is off', async () => {
    const { result } = await planResult(step(), use('checks'));
    expect(result).toMatchObject({ content: PLAN_UNAVAILABLE_TEXT, isError: true });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('records the own results of a verify with the one plan_record_checks query when off', async () => {
    answer({ passed: true });
    const input = { plan: PLAN, scope: 'plan', commit: 'a'.repeat(40), checks: [] };
    const { result } = await planResult(step({ nativeDevelopment: false }), use('verify', input));
    expect(result.isError).toBe(false);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    const [sql] = mocks.query.mock.calls[1] as [string];
    expect(sql).toContain('runtime.plan_record_checks(');
    expect(sql).not.toContain('_request(');
  });

  it.each([
    ['neither', {}],
    ['no checks', { commit: 'a'.repeat(40) }],
    ['no commit', { checks: [] }],
  ])('answers a verify with %s without a query when off', async (_, extra) => {
    const input = { plan: PLAN, scope: 'plan', ...extra };
    const { result } = await planResult(step({ nativeDevelopment: false }), use('verify', input));
    expect(result).toMatchObject({ content: SELF_RUN_ONLY_NEEDS_RESULTS_TEXT, isError: true });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('rejects an unknown action without a query', async () => {
    const { result } = await planResult(step(), use('drop'));
    expect(result).toMatchObject({ content: 'invalid: unknown plan action', isError: true });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('answers a plan refusal with its code', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    mocks.query.mockRejectedValueOnce(pgError('plan_not_yours', 'P0001'));
    const { result } = await planResult(step(), use('state', { plan: PLAN, to: 'pause' }));
    expect(result).toMatchObject({
      content:
        'plan_refused: plan_not_yours (this plan belongs to another agent or task; work only on the plan you were given)',
      isError: true,
    });
  });

  it('answers a record_review by another caller than the reviewer with its refusal', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [] });
    mocks.query.mockRejectedValueOnce(pgError('plan_reviewer_only', 'P0001'));
    const input = { verdict: 'pass', summary: 's', findings: [] };
    const s = step();
    const { result } = await planResult(s, use('record_review', input));
    expect(result).toMatchObject({
      content:
        'plan_refused: plan_reviewer_only (only the reviewer that was started for this review can record it)',
      isError: true,
    });
    expect(s.executed).toBeUndefined();
  });

  it.each(['22P02', '22001', '23514'])(
    'answers a %s error as plan_invalid, not as a failure',
    async (code) => {
      const warn = vi.fn();
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(pgError('x', code));
      const { result } = await planResult(step({ logger: { warn } }), use('note'));
      expect(result).toMatchObject({
        content:
          'plan_refused: plan_invalid (an argument is not valid for this plan; check the ids and values and try again)',
        isError: true,
      });
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no code', new Error('connection reset')],
    ['40001', pgError('serialization', '40001')],
    ['an unknown P0001', pgError('something_else', 'P0001')],
  ])('answers an error with %s as a store failure, logged without arguments', async (_, err) => {
    const warn = vi.fn();
    mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(err);
    const input = { plan: PLAN, text: SECRET };
    const { result } = await planResult(step({ logger: { warn } }), use('note', input));
    expect(result).toMatchObject({ content: PLAN_FAILED_TEXT, isError: true });
    expect(warn).toHaveBeenCalledOnce();
    const [fields, msg] = warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(msg).toBe('plan.failed');
    expect(fields).toMatchObject({ action: 'note', agentId: 'a1' });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it('carries the web taint for a tainted show result only, and wraps the result', async () => {
    answer({ view: 'summary', tainted: true });
    const tainted = await planResult(step(), use('show'));
    expect(tainted.result).toMatchObject({ isError: false, taint: ['web'] });
    expect(tainted.result.content).toContain('{"view":"summary","tainted":true}');
    expect(tainted.result.content).not.toBe('{"view":"summary","tainted":true}');
    answer({ view: 'summary', tainted: false });
    const clean = await planResult(step(), use('show'));
    expect(clean.result).not.toHaveProperty('taint');
  });

  it('carries the web taint for a write result whose plan summary is tainted', async () => {
    const input = { plan: PLAN, to: 'resume' };
    answer({ plan: { id: PLAN, tainted: true } });
    const tainted = await planResult(step(), use('state', input));
    expect(tainted.result).toMatchObject({ isError: false, taint: ['web'] });
    answer({ plan: { id: PLAN, tainted: false } });
    const clean = await planResult(step(), use('state', input));
    expect(clean.result).toMatchObject({ isError: false });
    expect(clean.result).not.toHaveProperty('taint');
    answer({ plan: null, tainted: true });
    const read = await planResult(step(), use('map', { plan: PLAN, op: 'read' }));
    expect(read.result).toMatchObject({ isError: false, taint: ['web'] });
  });

  it('marks the step executed after create and not after show', async () => {
    const s = step();
    answer({ view: 'summary', tainted: false });
    await planResult(s, use('show'));
    expect(s.executed).toBeUndefined();
    answer({ plan: {}, created: true });
    await planResult(s, use('create', { repo: '~/app', request: 'r', goal: 'g' }));
    expect(s.executed).toBe(true);
  });

  describe('with NATIVE_DEVELOPMENT on', () => {
    const on = (extra: Partial<PlanStep> = {}) => step({ nativeDevelopment: true, ...extra });
    const RUN = '01J0000000000000000000000B';
    const own = { plan: PLAN, scope: 'plan', commit: 'a'.repeat(40), checks: [] };
    const fnOf = (n: number) => (mocks.query.mock.calls[n] as [string])[0];

    it('hands a runtime verify to the runtime as a spawn call', async () => {
      answer({ mode: 'runtime', run_id: RUN });
      const out = await runPlanCall(on(), use('verify', { plan: PLAN, scope: 'plan' }));
      expect(out).toMatchObject({ spawn: { requestId: RUN, input: {}, planRun: { runId: RUN } } });
      expect(fnOf(1)).toContain('runtime.plan_verify_request(');
      expect(mocks.query).toHaveBeenCalledTimes(2);
    });

    it('hands checks to the runtime as a spawn call', async () => {
      answer({ run_id: RUN });
      const out = await runPlanCall(on(), use('checks', { plan: PLAN }));
      expect(out).toMatchObject({ spawn: { requestId: RUN, planRun: { runId: RUN } } });
      expect(fnOf(1)).toContain('runtime.plan_checks_request(');
    });

    it('records the own results of a self verify with plan_record_checks second', async () => {
      answer({ mode: 'self' });
      answer({ passed: true });
      const s = on();
      const { result } = await planResult(s, use('verify', own));
      expect(result.isError).toBe(false);
      expect(mocks.query).toHaveBeenCalledTimes(4);
      expect(fnOf(1)).toContain('runtime.plan_verify_request(');
      expect(fnOf(3)).toContain('runtime.plan_record_checks(');
      expect(s.executed).toBe(true);
    });

    it('makes no second query for a self verify without commit and checks', async () => {
      for (const input of [{ plan: PLAN }, { plan: PLAN, commit: 'a'.repeat(40) }]) {
        mocks.query.mockClear();
        answer({ mode: 'self' });
        const s = on();
        const { result } = await planResult(s, use('verify', input));
        expect(result).toMatchObject({ content: SELF_RUN_NEEDS_RESULTS_TEXT, isError: true });
        expect(mocks.query).toHaveBeenCalledTimes(2);
        expect(s.executed).toBeUndefined();
      }
    });

    it('answers a refused request with its refusal text', async () => {
      mocks.query.mockResolvedValueOnce({ rows: [] });
      mocks.query.mockRejectedValueOnce(pgError('plan_checks_pending', 'P0001'));
      const { result } = await planResult(on(), use('verify', { plan: PLAN }));
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toMatch(/^plan_refused: plan_checks_pending \(/);
    });

    it('answers plan_checks_approved with its own hint, not the generic text', async () => {
      mocks.query.mockResolvedValueOnce({ rows: [{ mode: 'self' }] });
      mocks.query.mockRejectedValueOnce(pgError('plan_checks_approved', 'P0001'));
      const input = { plan: PLAN, commit: 'a'.repeat(40), checks: [] };
      const { result } = await planResult(on(), use('verify', input));
      expect(result).toMatchObject({ isError: true });
      expect(result.content).toMatch(/^plan_refused: plan_checks_approved \(.*repo_path/);
    });

    it('refuses a repo_path that is no ~/ path before any query', async () => {
      const input = { plan: PLAN, repo_path: '/tmp/x' };
      const { result } = await planResult(on(), use('checks', input));
      expect(result).toMatchObject({ isError: true });
      expect(mocks.query).not.toHaveBeenCalled();
    });
  });
});
