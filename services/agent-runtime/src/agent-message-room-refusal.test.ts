import { Outcome } from '@magnet/guard-proto';
import type { ActionOutcome } from '@magnet/guard-proto';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createSendAgentMessage } from './agent-message.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const RECIPIENT = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FB4';
const REFUSAL =
  'send_agent_message is not available in rooms; hand off by @mentioning a room member in your reply';

/** A pool where the sender task's thread is a room (inRoom) or a plain 1:1 thread. */
function fakePool(inRoom: boolean) {
  const writes: string[] = [];
  const query = vi.fn((sql: string) => {
    if (sql.includes('INSERT')) {
      writes.push(sql);
      return Promise.resolve({ rows: [{ id: 'x' }], rowCount: 1 });
    }
    let rows: object[] = [];
    if (sql.includes('JOIN event_log.event')) rows = [{ thread_id: ROOM }];
    else if (sql.includes('FROM runtime.room WHERE')) {
      rows = inRoom ? [{ lead_agent_id: null, archived_at: null }] : [];
    } else if (sql.includes('FROM runtime.room_member')) {
      rows = inRoom ? [{ agent_id: SENDER, wake: 'mention' }] : [];
    } else if (sql.includes('FROM runtime.task')) rows = [{ hop: 0, correlation_id: null }];
    else if (sql.includes('count(*)')) rows = [{ n: 0 }];
    return Promise.resolve({ rows, rowCount: rows.length });
  });
  const pool = {
    connect: () => Promise.resolve({ query, release: vi.fn() }),
  } as unknown as pg.Pool;
  return { pool, writes };
}

function setup(inRoom: boolean) {
  const db = fakePool(inRoom);
  const proposeAction = vi.fn(() =>
    Promise.resolve({ outcome: Outcome.ALLOW } as unknown as ActionOutcome),
  );
  const resolveHandle = vi.fn(() => Promise.resolve({ id: RECIPIENT }));
  let n = 0;
  const send = createSendAgentMessage({
    pool: db.pool,
    agents: { resolveHandle },
    guard: { proposeAction },
    newId: () => `01ARZ3NDEKTSV4RRFFQ69G5FM${String(n++)}`,
  });
  const call = (input: object) =>
    send({
      userId: USER,
      taskId: TASK,
      senderAgentId: SENDER,
      definitionVersion: '1',
      requestId: '01ARZ3NDEKTSV4RRFFQ69G5FB1',
      input,
    });
  return { ...db, proposeAction, resolveHandle, call };
}

describe('send_agent_message from a room task (S3)', () => {
  it('refuses a direct send with a clear error, wakes nobody and writes nothing', async () => {
    const s = setup(true);
    expect(await s.call({ recipient: '@peer', text: 'hi' })).toEqual({
      status: 'rejected',
      error: REFUSAL,
    });
    expect(s.proposeAction).not.toHaveBeenCalled();
    expect(s.resolveHandle).not.toHaveBeenCalled();
    expect(s.writes).toEqual([]);
  });

  it('rejects the removed room: true form as invalid input', async () => {
    const s = setup(true);
    expect(await s.call({ room: true, to: ['@peer'], text: 'hi' })).toEqual({
      status: 'rejected',
      error: 'invalid send_agent_message input',
    });
    expect(s.proposeAction).not.toHaveBeenCalled();
    expect(s.writes).toEqual([]);
  });

  it('still sends from a 1:1 task (S6)', async () => {
    const s = setup(false);
    expect(await s.call({ recipient: '@peer', text: 'hi' })).toMatchObject({
      status: 'sent',
      duplicate: false,
    });
    expect(s.proposeAction).toHaveBeenCalledTimes(1);
    expect(s.writes.length).toBeGreaterThan(0);
  });
});
