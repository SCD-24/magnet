import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { Code, ConnectError } from '@connectrpc/connect';
import { fakePool } from '@magnet/db/testing';
import { PrChoice } from '@magnet/guard-proto';
import { ulid } from 'ulid';
import { describe, expect, it, vi } from 'vitest';
import { decideApproval } from './approvals.js';

const USER = ulid();
const order: string[] = [];
const setPrApproval = vi.fn(() => {
  order.push('setPrApproval');
  return Promise.resolve({});
});
const decide = vi.fn(() => {
  order.push('decideApproval');
  return Promise.resolve({ approved: true });
});
let lastCalls: { sql: string }[] = [];
const guard = { setPrApproval, decideApproval: decide } as never;

/** Sends one decision; the approval row the pool reads is `row`. */
async function send(row: object | undefined, body: Record<string, unknown>, flag = true) {
  const fake = fakePool({ rows: row === undefined ? [] : [row] });
  const { pool } = fake;
  lastCalls = fake.calls;
  const raw = [Buffer.from(JSON.stringify({ approve: true, actionHash: 'abc', ...body }))];
  const req = Object.assign(Readable.from(raw), { headers: { authorization: 'Bearer tok-a' } });
  const res = { writeHead: vi.fn(), end: vi.fn(), setHeader: vi.fn() };
  await decideApproval(
    { pool, guard, nativeDevelopment: flag },
    USER,
    'ap1',
    req as IncomingMessage,
    res as never as ServerResponse,
  );
  return res.writeHead.mock.calls[0]?.[0] as number;
}

const FUTURE = new Date(Date.now() + 3_600_000);
const askOnce = { pr_stage: 'open_pr', pr_ask_once: true, status: 'pending', expires_at: FUTURE };

describe('decision prAnswer', () => {
  it('stores the answer first, then sends the decision', async () => {
    order.length = 0;
    expect(await send(askOnce, { prAnswer: 'auto' })).toBe(200);
    expect(order).toEqual(['setPrApproval', 'decideApproval']);
    expect(setPrApproval).toHaveBeenLastCalledWith({
      userOidcToken: 'tok-a',
      openPr: PrChoice.AUTO,
    });
    await send(askOnce, { prAnswer: 'ask' });
    expect(setPrApproval).toHaveBeenLastCalledWith({
      userOidcToken: 'tok-a',
      openPr: PrChoice.ASK,
    });
  });

  it.each([
    ['a merge approval', { ...askOnce, pr_stage: 'merge_pr' }],
    ['an approval that is not ask-once', { ...askOnce, pr_ask_once: false }],
    ['an approval without a pull-request step', { ...askOnce, pr_stage: null, pr_ask_once: false }],
    ['an approval that is not the caller (no row)', undefined],
  ])('ignores the answer on %s and still decides', async (_name, row) => {
    setPrApproval.mockClear();
    decide.mockClear();
    expect(await send(row, { prAnswer: 'auto' })).toBe(200);
    expect(setPrApproval).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an approved approval', { status: 'approved' }],
    ['a denied approval', { status: 'denied' }],
    ['an expired status', { status: 'expired' }],
    ['a pending approval past its expiry', { expires_at: new Date(Date.now() - 1000) }],
  ])('ignores the answer on %s and still decides', async (_name, change) => {
    setPrApproval.mockClear();
    decide.mockClear();
    expect(await send({ ...askOnce, ...change }, { prAnswer: 'ask' })).toBe(200);
    expect(setPrApproval).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('ignores the answer entirely, with no query, when native development is off', async () => {
    setPrApproval.mockClear();
    decide.mockClear();
    expect(await send(askOnce, { prAnswer: 'auto' }, false)).toBe(200);
    expect(lastCalls).toEqual([]);
    expect(setPrApproval).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('sends no decision when storing the answer needs a step-up', async () => {
    decide.mockClear();
    setPrApproval.mockRejectedValueOnce(
      new ConnectError('step_up_required', Code.FailedPrecondition),
    );
    expect(await send(askOnce, { prAnswer: 'auto' })).toBe(403);
    expect(decide).not.toHaveBeenCalled();
  });

  it('stores nothing for a deny', async () => {
    setPrApproval.mockClear();
    decide.mockClear();
    await send(askOnce, { approve: false, prAnswer: 'auto' });
    expect(setPrApproval).not.toHaveBeenCalled();
    expect(decide).toHaveBeenCalledTimes(1);
  });

  it('rejects an answer other than ask or auto', async () => {
    setPrApproval.mockClear();
    expect(await send(askOnce, { prAnswer: 'maybe' })).toBe(400);
    expect(setPrApproval).not.toHaveBeenCalled();
  });
});
