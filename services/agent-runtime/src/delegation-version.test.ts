import { Code, ConnectError } from '@connectrpc/connect';
import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { prepareDelegation } from './delegation.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const LEAD = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const WORKER = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const REQ = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const MESSAGE = '01ARZ3NDEKTSV4RRFFQ69G5FB5';
const ALLOW = { outcome: Outcome.ALLOW, approvalId: '', reason: '' } as ActionOutcome;

/**
 * A delegation to WORKER that passes every check and the Guard, so it reaches delegate(); the
 * registry answers `recipient` for the worker. Records every statement the pool sees.
 */
function setup(recipient: () => Promise<{ definitionVersion?: string }>) {
  const sql: string[] = [];
  const query = vi.fn((text: string) => {
    sql.push(text);
    const rows = text.includes('t.delegation_depth')
      ? [{ hop: 0, correlation_id: null, delegation_depth: 0, thread_id: THREAD }]
      : [];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  const agents = {
    resolveHandle: () => Promise.resolve({ id: WORKER }),
    getAgent: ({ agentId }: { agentId: string }) =>
      agentId === WORKER
        ? recipient()
        : Promise.resolve({ handle: 'lead', canDelegateTo: [WORKER] }),
  };
  const proposeAction = vi.fn(() => Promise.resolve(ALLOW));
  const prepare = prepareDelegation({
    pool,
    agents,
    guard: { proposeAction },
    newId: () => MESSAGE,
  });
  const input = { recipient: '@worker', task: 'summarize the report' };
  const run = () =>
    prepare({
      ...{ userId: USER, taskId: TASK, senderAgentId: LEAD, definitionVersion: '3' },
      ...{ requestId: REQ, input, threadId: THREAD },
    });
  return { run, sql, proposeAction };
}

describe('prepareDelegation to a recipient without a pinnable version (#678)', () => {
  it.each([
    ['has no version', () => Promise.resolve({})],
    ['reports an unparsable version', () => Promise.resolve({ definitionVersion: 'x' })],
  ])('rejects when the recipient %s: no delegation row, no child task', async (_why, getAgent) => {
    const s = setup(getAgent);
    expect(await s.run()).toEqual({
      status: 'rejected',
      error: 'recipient agent has no active version; delegation not started',
    });
    expect(s.proposeAction).toHaveBeenCalledTimes(1);
    expect(s.sql.some((q) => q.includes('INSERT'))).toBe(false);
  });

  it('rejects when the registry answers NotFound for the recipient', async () => {
    const s = setup(() => Promise.reject(new ConnectError('gone', Code.NotFound)));
    expect(await s.run()).toEqual({ status: 'rejected', error: 'unknown recipient agent' });
    expect(s.sql.some((q) => q.includes('INSERT'))).toBe(false);
  });

  it('rethrows any other registry error so the activity is retried', async () => {
    const s = setup(() => Promise.reject(new ConnectError('down', Code.Unavailable)));
    await expect(s.run()).rejects.toThrow('down');
    expect(s.sql.some((q) => q.includes('INSERT'))).toBe(false);
  });
});
