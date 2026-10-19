import { Code, ConnectError } from '@connectrpc/connect';
import { createLogger } from '@magnet/service-kit';
import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createRoomReplySubscriber } from './room-reply-subscriber.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const ROOM = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const TASK = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const CORR = '01ARZ3NDEKTSV4RRFFQ69G5FB0';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const A = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FB3';
const logger = createLogger('test', 'silent');

const HANDLES: Record<string, string> = { a: A, b: B, sender: SENDER, outsider: 'Z' };

interface Seen {
  tasks: { agentId: string; hop: number; correlationId: string | null; requestedBy: string }[];
  events: { type: string; payload: Record<string, unknown> }[];
  seeded: number;
}

async function route(text: string, opts: { parentHop?: number; room?: boolean } = {}) {
  const seen: Seen = { tasks: [], events: [], seeded: 0 };
  const payload = { taskId: TASK, threadId: ROOM, agentId: SENDER, text };
  const run = (sql: string, params: unknown[] = []): Promise<unknown> => {
    if (sql.includes('ON CONFLICT (name) DO NOTHING')) seen.seeded += 1;
    if (sql.startsWith('SELECT id, user_id, payload')) {
      return Promise.resolve({ rows: [{ id: REPLY, user_id: USER, payload }] });
    }
    if (sql.includes('FROM runtime.room_member')) {
      const ids = [SENDER, A, B];
      return Promise.resolve({ rows: ids.map((agent_id) => ({ agent_id, wake: 'mention' })) });
    }
    if (sql.includes('FROM runtime.room WHERE')) {
      const rows = opts.room === false ? [] : [{ lead_agent_id: null, archived_at: null }];
      return Promise.resolve({ rows });
    }
    if (sql.includes('FROM runtime.task') && sql.includes('hop, correlation_id')) {
      return Promise.resolve({ rows: [{ hop: opts.parentHop ?? 0, correlation_id: CORR }] });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && sql.includes('NULL, NULL')) {
      seen.events.push({
        type: params[1] as string,
        payload: JSON.parse(params[2] as string) as Record<string, unknown>,
      });
    }
    if (sql.startsWith('INSERT INTO event_log.event') && params[3] === 'agent.message.dropped') {
      seen.events.push({
        type: 'agent.message.dropped',
        payload: JSON.parse(params[4] as string) as Record<string, unknown>,
      });
    }
    if (sql.startsWith('INSERT INTO runtime.task')) {
      seen.tasks.push({
        agentId: params[1] as string,
        hop: params[7] as number,
        correlationId: params[8] as string | null,
        requestedBy: params[6] as string,
      });
      return Promise.resolve({ rows: [{ id: TASK }] });
    }
    return Promise.resolve({ rows: [] });
  };
  const client = { query: run, release: vi.fn() };
  const pool = { query: run, connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  const start = vi.fn().mockResolvedValue({});
  const resolveHandle = vi.fn((r: { handle: string }) => {
    const id = HANDLES[r.handle];
    return id === undefined
      ? Promise.reject(new ConnectError('x', Code.NotFound))
      : Promise.resolve({ id });
  });
  const sub = createRoomReplySubscriber({
    pool,
    listenClientFactory: () => Promise.reject(new Error('unused')),
    agents: { getAgent: vi.fn(), resolveHandle, getDefaultAgent: vi.fn() },
    temporal: { workflow: { start } },
    logger,
    newId: () => TASK,
  });
  await sub.drain();
  return { ...seen, start, resolveHandle };
}

describe('room reply mentions', () => {
  it('seeds a new cursor at now so earlier replies are not replayed', async () => {
    expect((await route('hi')).seeded).toBe(1);
  });

  it('wakes a mentioned member at hop + 1 on the conversation correlation', async () => {
    const r = await route('over to @a please', { parentHop: 1 });
    expect(r.tasks).toEqual([
      { agentId: A, hop: 2, correlationId: CORR, requestedBy: `agent:${SENDER}` },
    ]);
    expect(r.start).toHaveBeenCalledTimes(1);
  });

  it('ignores self, @everyone and @all, and records non-members', async () => {
    const r = await route('@sender @everyone @all @outsider @ghost');
    expect(r.tasks).toEqual([]);
    expect(r.events.map((e) => e.payload['handle'])).toEqual(['outsider', 'ghost']);
    expect(r.resolveHandle).not.toHaveBeenCalledWith({ userId: USER, handle: 'everyone' });
  });

  it('does nothing for a reply without mentions, outside a room, or past the hop limit', async () => {
    expect((await route('no mentions here')).tasks).toEqual([]);
    expect((await route('hi @a', { room: false })).tasks).toEqual([]);
    const over = await route('hi @a', { parentHop: 5 });
    expect(over.tasks).toEqual([]);
    expect(over.events.map((e) => e.type)).toEqual(['agent.message.dropped']);
  });

  it('names the room thread and the limit on a hop_limit drop', async () => {
    const over = await route('hi @a', { parentHop: 3 });
    expect(over.events).toHaveLength(1);
    expect(over.events[0]?.payload).toMatchObject({
      ...{ reason: 'hop_limit', stage: 'delivery', threadId: ROOM },
      ...{ senderAgentId: SENDER, recipientAgentId: A, hop: 4, limit: 3 },
    });
  });
});
