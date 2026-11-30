import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import {
  executeWorkItem,
  isWorkItemTool,
  refusalText,
  runWorkItemCall,
  WORK_ITEM_FAILED_TEXT,
  WORK_ITEM_FUNCTIONS,
  WORK_ITEM_ROLE_SQL,
} from './executor.js';
import type { WorkItemStep } from './executor.js';
import { isWorkerExecutedTool } from '../activities/worker-tools.js';

const ITEM = '01J0000000000000000000000A';
const AGENT = '01J0000000000000000000000B';
const step = (extra: Partial<WorkItemStep> = {}): WorkItemStep => ({
  ...{ pool: {} as pg.Pool, userId: 'u1', agentId: 'a1', taskId: 't1' },
  ...extra,
});
const use = (action: string, input: Record<string, unknown> = {}) => ({
  ...{ toolUseId: 'tu1', modelName: `work_item__${action}`, action, input },
});
const pgError = (message: string, code?: string) => Object.assign(new Error(message), { code });

/** The mock answers by statement: role, handle lookups, the function, the handles of a result. */
function answer(result: Record<string, unknown>, handles: Record<string, string> = {}) {
  mocks.query.mockImplementation((sql: string, params?: unknown[]) => {
    if (sql === WORK_ITEM_ROLE_SQL) return { rows: [] };
    if (sql.includes('work_item_agent_by_handle')) {
      const id = Object.entries(handles).find(([, h]) => h === params?.[0])?.[0];
      return { rows: [{ id: id ?? null }] };
    }
    if (sql.includes('work_item_agent_handles')) {
      const ids = params?.[0] as string[];
      return {
        rows: ids.filter((i) => handles[i]).map((i) => ({ agent_id: i, handle: handles[i] })),
      };
    }
    return { rows: [{ result }] };
  });
}
const fnCall = () =>
  mocks.query.mock.calls.find(([sql]) => String(sql).includes('SELECT runtime.work_item_'));

describe('work_item executor', () => {
  beforeEach(() => vi.resetAllMocks());

  it('recognises the tool ref and counts it as worker-executed', () => {
    expect(isWorkItemTool('work_item@1:show')).toBe(true);
    expect(isWorkItemTool('plan@1:show')).toBe(false);
    expect(isWorkerExecutedTool('work_item@1:create')).toBe(true);
  });

  it.each(Object.entries(WORK_ITEM_FUNCTIONS))(
    'runs %s as runtime.%s after the role statement',
    async (action, fn) => {
      answer({ ok: 1 });
      const input: Record<string, Record<string, unknown>> = {
        create: { title: 't' },
        show: { item: ITEM },
        list: {},
        fact: { item: ITEM, claim: 'c' },
        state: { item: ITEM, to: 'open' },
        handoff: { item: ITEM, agent: '@dev' },
        update: { item: ITEM, ref: null },
      };
      answer({ ok: 1 }, { [AGENT]: '@dev' });
      const { result } = await runWorkItemCall(step(), use(action, input[action]));
      expect(result.isError).toBe(false);
      expect(mocks.query).toHaveBeenNthCalledWith(1, WORK_ITEM_ROLE_SQL);
      expect(String(fnCall()?.[0])).toContain(`runtime.${fn}($1, $2::jsonb, $3)`);
    },
  );

  it('takes the taint flag from the step only: no input field sets or clears it', async () => {
    answer({ item: { id: ITEM } });
    await executeWorkItem(step({ taint: ['web'] }), 'create', { title: 't' });
    expect(fnCall()?.[1]).toEqual(['t1', '{"title":"t"}', true]);
    mocks.query.mockClear();
    await executeWorkItem(step(), 'create', { title: 't' });
    expect(fnCall()?.[1]).toEqual(['t1', '{"title":"t"}', false]);
    mocks.query.mockClear();
    for (const stray of ['tainted', 'taint', 'p_tainted', 'user_id', 'agent_id', 'task_id']) {
      const out = await executeWorkItem(step({ taint: ['web'] }), 'create', {
        title: 't',
        [stray]: false,
      });
      expect(out).toEqual({ ok: false, text: `invalid: ${stray} is not a field of create` });
    }
    expect(fnCall()).toBeUndefined();
  });

  it('passes the pull request link of an update through to the store unchanged', async () => {
    answer({ item: { id: ITEM } });
    const pr = { repo: 'github.com/acme/app', number: 7 };
    await executeWorkItem(step(), 'update', { item: ITEM, pr });
    expect(fnCall()?.[1]).toEqual(['t1', JSON.stringify({ item: ITEM, pr }), false]);
    mocks.query.mockClear();
    await executeWorkItem(step(), 'update', { item: ITEM, pr: null });
    expect(fnCall()?.[1]).toEqual(['t1', JSON.stringify({ item: ITEM, pr: null }), false]);
    mocks.query.mockClear();
    const out = await executeWorkItem(step(), 'create', { title: 't', pr });
    expect(out).toEqual({ ok: false, text: 'invalid: pr is not a field of create' });
    expect(fnCall()).toBeUndefined();
  });

  it('refuses an unknown action without touching the store', async () => {
    const out = await executeWorkItem(step(), 'purge', {});
    expect(out).toEqual({ ok: false, text: 'invalid: unknown work_item action' });
    await expect(executeWorkItem(step(), 'constructor', {})).resolves.toMatchObject({ ok: false });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('turns each handle into an agent id before the call, and ids back into handles after it', async () => {
    answer(
      { item: { id: ITEM, owner_agent_id: AGENT, facts: [{ observer_agent_id: AGENT }] } },
      { [AGENT]: '@dev' },
    );
    const out = await executeWorkItem(step(), 'handoff', { item: ITEM, agent: '@Dev' });
    expect(fnCall()?.[1]).toEqual(['t1', JSON.stringify({ item: ITEM, agent: AGENT }), false]);
    expect(out).toMatchObject({
      ok: true,
      result: {
        item: {
          owner_agent_handle: '@dev',
          facts: [{ observer_agent_id: AGENT, observer_agent_handle: '@dev' }],
        },
      },
    });
  });

  it('adds the @ to a handle given without it, and never looks up a malformed one', async () => {
    answer({ item: {} }, { [AGENT]: '@dev' });
    await executeWorkItem(step(), 'state', { item: ITEM, to: 'waiting', waiting_on: 'dev' });
    expect(fnCall()?.[1]).toEqual([
      't1',
      JSON.stringify({ item: ITEM, to: 'waiting', waiting_on: AGENT }),
      false,
    ]);
    mocks.query.mockClear();
    answer({ item: {} });
    const out = await executeWorkItem(step(), 'state', {
      item: ITEM,
      to: 'waiting',
      waiting_on: "x'; --",
    });
    expect(out).toEqual({ ok: false, text: refusalText('work_item_agent_unknown') });
    expect(mocks.query.mock.calls.filter(([s]) => String(s).includes('by_handle'))).toHaveLength(0);
  });

  it('answers work_item_agent_unknown for a handle no live agent holds, and calls no function', async () => {
    answer({}, {});
    const out = await executeWorkItem(step(), 'fact', {
      ...{ item: ITEM, claim: 'c', source: 'relayed', relayed_from: '@ghost' },
    });
    expect(out).toEqual({ ok: false, text: refusalText('work_item_agent_unknown') });
    expect(fnCall()).toBeUndefined();
  });

  it('wraps every result as untrusted; a show and a list always carry the web taint', async () => {
    answer({ items: [] });
    const list = await runWorkItemCall(step(), use('list'));
    expect(list.result.content).toContain('<untrusted_tool_output tool="work_item__list">');
    expect(list.result.taint).toEqual(['web']);
    answer({ item: { id: ITEM, tainted: false } });
    const show = await runWorkItemCall(step(), use('show', { item: ITEM }));
    expect(show.result.taint).toEqual(['web']);
  });

  it('taints a write result only when the item it returns is tainted, and marks the step executed', async () => {
    const s = step();
    answer({ item: { id: ITEM, tainted: false } });
    const clean = await runWorkItemCall(s, use('create', { title: 't' }));
    expect(clean.result.taint).toBeUndefined();
    expect(s.executed).toBe(true);
    answer({ item: { id: ITEM, tainted: true } });
    const dirty = await runWorkItemCall(step(), use('create', { title: 't' }));
    expect(dirty.result.taint).toEqual(['web']);
  });

  it('does not mark the step executed after a read or a refusal', async () => {
    const s = step();
    answer({ items: [] });
    await runWorkItemCall(s, use('list'));
    expect(s.executed).toBeUndefined();
    mocks.query.mockReset();
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(pgError('work_item_done', 'P0001'));
    const out = await runWorkItemCall(s, use('update', { item: ITEM, ref: null }));
    expect(out.result.isError).toBe(true);
    expect(s.executed).toBeUndefined();
  });

  it('turns a store refusal into its code and hint, and any other failure into the fixed text with a log', async () => {
    const warn = vi.fn();
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(pgError('work_item_rev_mismatch', 'P0001'));
    const refused = await executeWorkItem(step({ logger: { warn } }), 'show', { item: ITEM });
    expect(refused).toEqual({ ok: false, text: refusalText('work_item_rev_mismatch') });
    expect(refused).toMatchObject({
      text: expect.stringContaining('work_item_refused: work_item_rev_mismatch (') as string,
    });
    for (const err of [
      pgError('some other message', 'P0001'),
      pgError('boom', '57P01'),
      new Error('no code'),
    ]) {
      mocks.query.mockReset();
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(err);
      const out = await executeWorkItem(step({ logger: { warn } }), 'show', { item: ITEM });
      expect(out).toEqual({ ok: false, text: WORK_ITEM_FAILED_TEXT });
    }
    expect(warn).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(ITEM);
  });

  it('maps a data exception and an integrity violation to work_item_invalid', async () => {
    for (const code of ['22P02', '23514']) {
      mocks.query.mockReset();
      mocks.query.mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(pgError('x', code));
      const out = await executeWorkItem(step(), 'show', { item: ITEM });
      expect(out).toEqual({ ok: false, text: refusalText('work_item_invalid') });
    }
  });
});
