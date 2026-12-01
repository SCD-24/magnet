import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { createDeliveryActivities } from './delivery-activities.js';

const EXPIRES = new Date('2030-01-01T00:00:00.000Z');

function poolReturning(rows: unknown[]): { pool: pg.Pool; query: ReturnType<typeof vi.fn> } {
  const query = vi.fn((text: string) =>
    Promise.resolve(text.includes('FROM') ? { rows } : { rows: [], rowCount: 0 }),
  );
  const client = { query, release: vi.fn() };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, query };
}

const row = (risk: string, code: string | null) => ({
  id: 'AP1',
  risk_class: risk,
  action: { kind: 'send', tool_ref: 'mail@1#send', destination: 'a@b.c' },
  expires_at: EXPIRES,
  channel_code: code,
});

describe('loadApprovalPrompts', () => {
  it.each(['write_irreversible', 'spend'])('%s: web-only, no code, no link', async (risk) => {
    const { pool } = poolReturning([row(risk, '1234')]);
    const acts = createDeliveryActivities({ pool });
    const [prompt] = await acts.loadApprovalPrompts({
      userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      approvalIds: ['AP1'],
    });
    expect(prompt?.webOnly).toBe(true);
    expect(prompt).not.toHaveProperty('webLink');
    expect(prompt).not.toHaveProperty('code');
    expect(prompt?.summary).toBe('send · mail@1#send · a@b.c');
    expect(prompt?.expiresAt).toBe(EXPIRES.toISOString());
  });

  it('lower risk: channel code, no link', async () => {
    const { pool } = poolReturning([row('write_reversible', '1234')]);
    const acts = createDeliveryActivities({ pool });
    const [prompt] = await acts.loadApprovalPrompts({
      userId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      approvalIds: ['AP1'],
    });
    expect(prompt?.code).toBe('1234');
    expect(prompt).not.toHaveProperty('webOnly');
  });
});

describe('delivery disabled', () => {
  it('no-ops without clients', async () => {
    const { pool } = poolReturning([]);
    const acts = createDeliveryActivities({ pool });
    const req = {
      userId: 'U',
      agentId: 'A',
      destination: { kind: 'sms' as const, conversationRef: 'c', externalUserId: 'x' },
      items: [{ kind: 'reply' as const, text: 't' }],
    };
    expect(await acts.deliverNotify(req)).toEqual({ delivered: false });
    expect(
      await acts.enqueueDigest({
        userId: 'U',
        agentId: 'A',
        items: [{ kind: 'result', replyEventId: 'R' }],
      }),
    ).toEqual({
      delivered: false,
    });
  });
});

describe('getNotificationRoute', () => {
  it('maps the identity to a destination', async () => {
    const { pool } = poolReturning([]);
    const channelLinks = {
      getNotificationRoute: vi.fn().mockResolvedValue({
        destination: { kind: 'slack', externalUserId: 'U1', address: 'C1' },
        quietStartMin: 60,
        timezone: 'Europe/Paris',
        batchWindowSecs: 30,
      }),
    };
    const acts = createDeliveryActivities({ pool, channelLinks });
    expect(await acts.getNotificationRoute({ userId: 'U', agentId: 'A' })).toEqual({
      destination: { kind: 'slack', externalUserId: 'U1', conversationRef: 'C1' },
      quietStartMin: 60,
      timezone: 'Europe/Paris',
      batchWindowSecs: 30,
    });
  });

  it('omits the destination for unknown kinds', async () => {
    const { pool } = poolReturning([]);
    const channelLinks = {
      getNotificationRoute: vi.fn().mockResolvedValue({
        destination: { kind: 'fax', externalUserId: 'U1', address: 'C1' },
        timezone: '',
        batchWindowSecs: 0,
      }),
    };
    const route = await createDeliveryActivities({ pool, channelLinks }).getNotificationRoute({
      userId: 'U',
      agentId: 'A',
    });
    expect(route).toEqual({ timezone: 'UTC', batchWindowSecs: 0 });
  });
});

describe('loadReplyText', () => {
  const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

  /** A pool that answers the thread-state read and the reply read from fixed rows. */
  function replyPool(archivedAt: Date | null, reply: { text?: string } | undefined) {
    const query = vi.fn((text: string) => {
      if (text.includes('runtime.thread_state')) {
        return Promise.resolve({ rows: [{ archived_at: archivedAt }] });
      }
      if (text.includes('event_log.event')) {
        return Promise.resolve({ rows: reply === undefined ? [] : [{ text: reply.text ?? null }] });
      }
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const client = { query, release: vi.fn() };
    return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, query };
  }

  const replyReads = (query: ReturnType<typeof vi.fn>) =>
    query.mock.calls.filter(([text]) => String(text).includes('event_log.event'));

  it('returns the text of an active thread', async () => {
    const { pool } = replyPool(null, { text: 'hello' });
    const acts = createDeliveryActivities({ pool });
    expect(await acts.loadReplyText({ userId: USER, replyEventId: 'E1', threadId: THREAD })).toBe(
      'hello',
    );
  });

  it('returns null and reads no reply when the thread is archived', async () => {
    const { pool, query } = replyPool(new Date(), { text: 'hello' });
    const acts = createDeliveryActivities({ pool });
    expect(
      await acts.loadReplyText({ userId: USER, replyEventId: 'E1', threadId: THREAD }),
    ).toBeNull();
    expect(replyReads(query)).toHaveLength(0);
  });

  it('without a threadId (an old workflow) it does not check the thread', async () => {
    const { pool, query } = replyPool(new Date(), { text: 'hello' });
    const acts = createDeliveryActivities({ pool });
    expect(await acts.loadReplyText({ userId: USER, replyEventId: 'E1' })).toBe('hello');
    expect(query.mock.calls.some(([t]) => String(t).includes('thread_state'))).toBe(false);
  });

  it('reads only this user agent.reply by id', async () => {
    const { pool, query } = replyPool(null, { text: 'x' });
    const acts = createDeliveryActivities({ pool });
    await acts.loadReplyText({ userId: USER, replyEventId: 'E1' });
    const [[sql, params]] = replyReads(query) as [[string, unknown[]]];
    expect(sql).toContain("type = 'agent.reply'");
    expect(sql).toContain('user_id = $2');
    expect(params).toEqual(['E1', USER]);
  });

  it('an event that is not found reads as empty text', async () => {
    const { pool } = replyPool(null, undefined);
    const acts = createDeliveryActivities({ pool });
    expect(await acts.loadReplyText({ userId: USER, replyEventId: 'E1' })).toBe('');
  });
});

describe('threadArchived', () => {
  const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const THREAD = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

  /** A pool whose thread-state and room reads answer from fixed rows. */
  function archivePool(thread: Date | null, room: Date | null) {
    const query = vi.fn((text: string) => {
      if (text.includes('runtime.thread_state')) {
        return Promise.resolve({ rows: [{ archived_at: thread }] });
      }
      if (text.includes('runtime.room')) return Promise.resolve({ rows: [{ archived_at: room }] });
      return Promise.resolve({ rows: [], rowCount: 0 });
    });
    const client = { query, release: vi.fn() };
    return { connect: () => Promise.resolve(client) } as unknown as pg.Pool;
  }

  it.each([
    ['an archived thread', new Date(), null, true],
    ['an archived room', null, new Date(), true],
    ['a live thread', null, null, false],
  ])('%s -> %s', async (_name, thread, room, expected) => {
    const acts = createDeliveryActivities({ pool: archivePool(thread, room) });
    expect(await acts.threadArchived({ userId: USER, threadId: THREAD })).toBe(expected);
  });
});
