import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { runPlanCall } from './executor.js';
import type { PlanStep } from './executor.js';

const PLAN = '01J0000000000000000000000A';
const ALL = {
  review_mode: 'before_ship',
  verify_attempts: 3,
  wave_width: null,
  force_with_lease: false,
  job_minutes_max: 30,
  rerun_failed: false,
  test_first: false,
  question_style: 'ask',
  map_in_repo: false,
  check_budget: 'off',
  affected_tests: false,
};
const warn = vi.fn();
const step = (): PlanStep => ({
  ...{
    pool: {} as pg.Pool,
    userId: 'u1',
    agentId: 'a1',
    taskId: 't1',
    tools: [],
    logger: { warn },
  },
});
const use = (action: string, input: Record<string, unknown>) => ({
  ...{ toolUseId: 'tu1', modelName: `plan__${action}`, action, input },
});
/** The statements the query mock saw, as text. */
const sqls = () => mocks.query.mock.calls.map((call) => String(call[0]));
/** The query mock answers the role statement, the show, then the settings read. */
function answerShow(view: string, context: 'ok' | 'fails') {
  mocks.query
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ result: { view, plan: { id: PLAN } } }] })
    .mockResolvedValueOnce({ rows: [] });
  if (context === 'ok') {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ result: { settings: ALL, tainted: false } }] })
      .mockResolvedValueOnce({ rows: [] });
  } else {
    mocks.query.mockRejectedValueOnce(new Error('do-not-log-this-text'));
  }
}
/** The unwrapped result of a show use. */
async function shown(view: string): Promise<Record<string, unknown>> {
  const out = await runPlanCall(step(), use('show', { plan: PLAN, view }));
  if (!('result' in out)) throw new Error('expected a tool result');
  expect(out.result.isError).toBe(false);
  return JSON.parse(String(out.result.content).split('\n')[1]) as Record<string, unknown>;
}

describe('plan show settings', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.query.mockResolvedValue({ rows: [] });
  });

  it.each(['summary', 'next', 'brief'])(
    'the %s view carries the settings that are on',
    async (view) => {
      answerShow(view, 'ok');
      const { settings } = await shown(view);
      const keys = Object.keys(settings as Record<string, unknown>);
      expect(keys).toEqual(
        expect.arrayContaining(['review_mode', 'verify_attempts', 'job_minutes_max']),
      );
      expect(settings).toMatchObject({ review_mode: 'before_ship', verify_attempts: 3 });
      expect(sqls().some((sql) => sql.includes('runtime.plan_context('))).toBe(true);
    },
  );

  it('leaves out a key the catalogue has not turned on', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ result: { view: 'summary' } }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ result: { settings: { ...ALL, not_a_key: 1 } } }] })
      .mockResolvedValueOnce({ rows: [] });
    const { settings } = await shown('summary');
    expect(settings).not.toHaveProperty('not_a_key');
  });

  it.each(['findings', 'checks', 'list'])(
    'the %s view gets no settings and no context call',
    async (view) => {
      mocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ result: { view } }] });
      expect(await shown(view)).not.toHaveProperty('settings');
      expect(sqls().join('\n')).not.toContain('plan_context');
    },
  );

  it('a failing settings read still returns the plan, rolls back and logs no argument', async () => {
    answerShow('summary', 'fails');
    mocks.query.mockResolvedValueOnce({ rows: [] });
    const out = await shown('summary');
    expect(out).toMatchObject({ view: 'summary', plan: { id: PLAN } });
    expect(out).not.toHaveProperty('settings');
    expect(sqls().at(-1)).toBe('ROLLBACK TO SAVEPOINT plan_context');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('do-not-log-this-text');
  });

  it('no other action calls the settings read', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ result: { plan: { id: PLAN } } }] });
    await runPlanCall(step(), use('note', { plan: PLAN, text: 'n' }));
    expect(sqls().join('\n')).not.toContain('plan_context');
    expect(sqls().join('\n')).not.toContain('SAVEPOINT');
  });

  describe('standards', () => {
    const STANDARDS = {
      groups: { testing: { coverage: { value: 80, source: 'repo' } } },
      rules: [],
    };
    const answerWith = (view: string, context: Record<string, unknown>) =>
      mocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ result: { view, plan: { id: PLAN } } }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ result: { settings: ALL, ...context } }] })
        .mockResolvedValueOnce({ rows: [] });

    it.each(['summary', 'brief'])('the %s view carries them and is tainted', async (view) => {
      answerWith(view, { standards: STANDARDS, tainted: true });
      const out = await shown(view);
      expect(out).toMatchObject({ standards: STANDARDS, tainted: true });
    });

    it('a context without repo values is not tainted', async () => {
      answerWith('summary', { standards: STANDARDS, tainted: false });
      const out = await shown('summary');
      expect(out).toHaveProperty('standards');
      expect(out).not.toHaveProperty('tainted');
    });

    it('the next view carries neither standards nor taint', async () => {
      answerWith('next', { standards: STANDARDS, tainted: true });
      const out = await shown('next');
      expect(out).not.toHaveProperty('standards');
      expect(out).not.toHaveProperty('tainted');
    });

    it('a failing context read gives no standards and no taint', async () => {
      answerShow('brief', 'fails');
      mocks.query.mockResolvedValueOnce({ rows: [] });
      const out = await shown('brief');
      expect(out).not.toHaveProperty('standards');
      expect(out).not.toHaveProperty('tainted');
    });

    it('an update with repo_standards is called with p_tainted true', async () => {
      mocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ result: { plan: { id: PLAN } } }] });
      const input = { plan: PLAN, repo_standards: { version: 1 } };
      await runPlanCall(step(), use('update', input));
      const call = mocks.query.mock.calls.find((c) => String(c[0]).includes('plan_update'));
      expect((call?.[1] as unknown[])[2]).toBe(true);
    });

    it('an update without repo_standards is called with p_tainted false', async () => {
      mocks.query
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ result: { plan: { id: PLAN } } }] });
      await runPlanCall(step(), use('update', { plan: PLAN, goal: 'g' }));
      const call = mocks.query.mock.calls.find((c) => String(c[0]).includes('plan_update'));
      expect((call?.[1] as unknown[])[2]).toBe(false);
    });
  });
});
