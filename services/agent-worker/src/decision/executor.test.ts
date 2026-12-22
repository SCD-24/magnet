import type pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@magnet/db', () => ({
  withUserContext: (_pool: unknown, _user: string, fn: (c: unknown) => Promise<unknown>) =>
    fn({ query: mocks.query }),
}));

import { isWorkerExecutedTool } from '../activities/worker-tools.js';
import {
  DECISION_ARCHIVED_TEXT,
  DECISION_FAILED_TEXT,
  DECISION_LIMIT_TEXT,
  DECISION_NO_THREAD_TEXT,
  DECISION_ROLE_SQL,
  DECISION_TAINT_INVALID_TEXT,
  DECISION_TEXT_INVALID_TEXT,
  isDecisionTool,
  runDecisionCall,
} from './executor.js';
import type { DecisionStep } from './executor.js';

const REQUEST = '01J0000000000000000000000R';
const THREAD = '01J0000000000000000000000T';
const step = (extra: Partial<DecisionStep> = {}): DecisionStep => ({
  ...{ pool: {} as pg.Pool, userId: 'u1', agentId: 'a1', taskId: 't1', threadId: THREAD },
  storedTaint: [],
  ...extra,
});
const use = (input: unknown, requestId = REQUEST) => ({
  ...{ toolUseId: 'tu1', modelName: 'decision__record', action: 'record', input },
  ...{ requestId, newId: () => 'NEWID' },
});
const pgError = (code: string, constraint?: string) =>
  Object.assign(new Error('secret text of the decision'), { code, constraint });
const inserts = () => mocks.query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO'));

function answer(existing = false) {
  mocks.query.mockImplementation((sql: string) => {
    if (String(sql).startsWith('SELECT id')) return { rows: [], rowCount: existing ? 1 : 0 };
    return { rows: [], rowCount: 0 };
  });
}

describe('decision executor', () => {
  beforeEach(() => vi.resetAllMocks());

  it('recognises the tool ref and counts it as worker-executed', () => {
    expect(isDecisionTool('decision@1:record')).toBe(true);
    expect(isDecisionTool('work_item@1:create')).toBe(false);
    expect(isWorkerExecutedTool('decision@1:record')).toBe(true);
  });

  it('writes one row as the decision role with the ids of the task and returns its id', async () => {
    answer();
    const s = step({ storedTaint: [], taint: [] });
    const out = await runDecisionCall(s, use({ text: 'use Postgres' }));
    expect(out.result).toMatchObject({ isError: false, content: JSON.stringify({ id: REQUEST }) });
    expect(mocks.query.mock.calls[0]?.[0]).toBe(DECISION_ROLE_SQL);
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0]?.[1]).toEqual([REQUEST, 'u1', THREAD, 'a1', 'use Postgres', []]);
    expect(s.executed).toBe(true);
  });

  it.each([
    ['agent_id', { agent_id: 'other' }],
    ['thread_id', { thread_id: '01J0000000000000000000000X' }],
    ['taint', { taint: [] }],
    ['source', { source: 'user' }],
    ['user_id', { user_id: 'u2' }],
  ])('refuses %s in the input and writes nothing', async (key, extra) => {
    answer();
    const out = await runDecisionCall(step(), use({ text: 'x', ...extra }));
    expect(out.result).toMatchObject({
      isError: true,
      content: `invalid: ${key} is not a field of record`,
    });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ text: '' }], [{ text: '   ' }], [{ text: 7 }], [{ text: 'x'.repeat(1001) }]])(
    'refuses text %j',
    async (input) => {
      const out = await runDecisionCall(step(), use(input));
      expect(out.result).toMatchObject({ isError: true, content: DECISION_TEXT_INVALID_TEXT });
      expect(mocks.query).not.toHaveBeenCalled();
    },
  );

  it('answers unavailable without a database call when the task has no thread', async () => {
    const out = await runDecisionCall(step({ threadId: undefined }), use({ text: 'x' }));
    expect(out.result).toMatchObject({ isError: true, content: DECISION_NO_THREAD_TEXT });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('stores the union of the stored labels and this round labels', async () => {
    answer();
    await runDecisionCall(step({ storedTaint: ['web'], taint: ['mcp'] }), use({ text: 'x' }));
    expect(inserts()[0]?.[1]?.[5]).toEqual(['web', 'mcp']);
  });

  it('stores web when the stored labels were never computed', async () => {
    answer();
    await runDecisionCall(step({ storedTaint: undefined, taint: [] }), use({ text: 'x' }));
    expect(inserts()[0]?.[1]?.[5]).toEqual(['web']);
  });

  it('stores web when a context turn had no labels', async () => {
    answer();
    await runDecisionCall(step({ storedLabelsMissing: true }), use({ text: 'x' }));
    expect(inserts()[0]?.[1]?.[5]).toEqual(['web']);
  });

  it('stores web when the step read labels it cannot tell', async () => {
    answer();
    await runDecisionCall(step({ labels: { unreadable: true } }), use({ text: 'x' }));
    expect(inserts()[0]?.[1]?.[5]).toEqual(['web']);
  });

  it('stores the labels of connector reads made in this round', async () => {
    answer();
    await runDecisionCall(step({ storedReadTaint: ['web'] }), use({ text: 'x' }));
    expect(inserts()[0]?.[1]?.[5]).toEqual(['web']);
  });

  it('refuses rather than truncates a label set the table would reject', async () => {
    const many = Array.from({ length: 9 }, (_, i) => `l${String(i)}`);
    const out = await runDecisionCall(step({ storedTaint: many }), use({ text: 'x' }));
    expect(out.result).toMatchObject({ isError: true, content: DECISION_TAINT_INVALID_TEXT });
    const long = await runDecisionCall(step({ storedTaint: ['y'.repeat(33)] }), use({ text: 'x' }));
    expect(long.result).toMatchObject({ isError: true, content: DECISION_TAINT_INVALID_TEXT });
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it('writes nothing again for a retry that finds its row', async () => {
    answer(true);
    const out = await runDecisionCall(step(), use({ text: 'x' }));
    expect(out.result).toMatchObject({ isError: false, content: JSON.stringify({ id: REQUEST }) });
    expect(inserts()).toHaveLength(0);
  });

  it('treats a unique violation on the id as success', async () => {
    mocks.query.mockImplementation((sql: string) => {
      if (String(sql).includes('INSERT INTO')) throw pgError('23505', 'decision_record_pkey');
      return { rows: [], rowCount: 0 };
    });
    const out = await runDecisionCall(step(), use({ text: 'x' }));
    expect(out.result).toMatchObject({ isError: false });
  });

  it('takes a new id when the request id is not a ULID', async () => {
    answer();
    await runDecisionCall(step(), use({ text: 'x' }, 'req1'));
    expect(inserts()[0]?.[1]?.[0]).toBe('NEWID');
  });

  it.each([
    ['23514', 'decision_record_thread_cap', DECISION_LIMIT_TEXT],
    ['23514', 'decision_record_agent_live', DECISION_ARCHIVED_TEXT],
    ['23514', 'decision_record_room_live', DECISION_ARCHIVED_TEXT],
    ['23514', 'decision_record_text_ck', DECISION_TEXT_INVALID_TEXT],
    ['42501', undefined, DECISION_FAILED_TEXT],
    ['57P01', undefined, DECISION_FAILED_TEXT],
  ])('maps database error %s %s and never logs the text', async (code, constraint, text) => {
    mocks.query.mockImplementation((sql: string) => {
      if (String(sql).includes('INSERT INTO')) throw pgError(code, constraint);
      return { rows: [], rowCount: 0 };
    });
    const warn = vi.fn();
    const out = await runDecisionCall(step({ logger: { warn } }), use({ text: 'x' }));
    expect(out.result).toMatchObject({ isError: true, content: text });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret text');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('"x"');
  });
});
