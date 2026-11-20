import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_UNAVAILABLE_TEXT } from '@magnet/api-contract/plan';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { isPlanTool, PLAN_FAILED_TEXT, runPlanCall } from './executor.js';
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
  ['verify', { plan: PLAN, scope: 'plan' }, 'plan_record_checks'],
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

  it('answers checks, the only action off, as unavailable without a query', async () => {
    const { result } = await planResult(step(), use('checks'));
    expect(result).toMatchObject({ content: PLAN_UNAVAILABLE_TEXT, isError: true });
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
});
