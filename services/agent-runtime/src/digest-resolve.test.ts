import { describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import { resolveDigestItems } from './digest-resolve.js';
import { isDigestRef } from './delivery-types.js';

const USER = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const AGENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const R1 = '01ARZ3NDEKTSV4RRFFQ69G5FB1';
const AP1 = '01ARZ3NDEKTSV4RRFFQ69G5FB2';

function pool(replies: unknown[], approvals: unknown[]) {
  const query = vi.fn((text: string, params?: unknown[]) => {
    if (text.includes('event_log.event')) return Promise.resolve({ rows: replies, params });
    if (text.includes('policy.approval')) return Promise.resolve({ rows: approvals, params });
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
  const client = { query, release: vi.fn() };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, query };
}

const approvalRow = (risk: string) => ({
  id: AP1,
  risk_class: risk,
  action: { kind: 'send', tool_ref: 'mail@1#send', destination: 'a@b.c' },
  expires_at: new Date('2030-01-01T00:00:00.000Z'),
  channel_code: '1234',
});

describe('resolveDigestItems', () => {
  it('rebuilds items from database rows, never from the refs', async () => {
    const { pool: p } = pool([{ id: R1, text: 'real result' }], [approvalRow('spend')]);
    const items = await resolveDigestItems(p, {
      userId: USER,
      agentId: AGENT,
      items: [
        { kind: 'result', replyEventId: R1 },
        { kind: 'approval', approvalId: AP1 },
        { kind: 'blocker', approvalExpired: true },
      ],
    });
    expect(items).toEqual([
      { kind: 'result', text: 'real result' },
      {
        kind: 'approval',
        text: 'Approval needed: send · mail@1#send · a@b.c',
        approval: {
          approvalId: AP1,
          riskClass: 'spend',
          summary: 'send · mail@1#send · a@b.c',
          expiresAt: '2030-01-01T00:00:00.000Z',
          webOnly: true,
        },
      },
      {
        kind: 'blocker',
        text: 'I could not complete this task: an approval expired before it was answered.',
      },
    ]);
  });

  it('drops refs the database does not return for this user (other tenant, decided, expired)', async () => {
    const { pool: p, query } = pool([], []);
    const items = await resolveDigestItems(p, {
      userId: USER,
      agentId: AGENT,
      items: [
        { kind: 'result', replyEventId: R1 },
        { kind: 'approval', approvalId: AP1 },
      ],
    });
    expect(items).toEqual([]);
    const sql = query.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain("status = 'pending'");
    expect(sql).toContain('expires_at > now()');
    expect(sql).toContain("type = 'agent.reply'");
    const args = query.mock.calls.filter((c) => Array.isArray(c[1]));
    expect(args.some((c) => (c[1] as unknown[]).includes(USER))).toBe(true);
    expect(args.some((c) => (c[1] as unknown[]).includes(AGENT))).toBe(true);
  });

  it('delivers a ref once and skips empty replies', async () => {
    const { pool: p } = pool([{ id: R1, text: 'x' }], []);
    const dup = { kind: 'result' as const, replyEventId: R1 };
    expect(
      await resolveDigestItems(p, { userId: USER, agentId: AGENT, items: [dup, dup] }),
    ).toEqual([{ kind: 'result', text: 'x' }]);
    const { pool: empty } = pool([{ id: R1, text: null }], []);
    expect(await resolveDigestItems(empty, { userId: USER, agentId: AGENT, items: [dup] })).toEqual(
      [],
    );
  });
});

describe('isDigestRef', () => {
  it('accepts references and nothing that carries content', () => {
    expect(isDigestRef({ kind: 'result', replyEventId: R1 })).toBe(true);
    expect(isDigestRef({ kind: 'approval', approvalId: AP1 })).toBe(true);
    expect(isDigestRef({ kind: 'blocker' })).toBe(true);
    expect(isDigestRef({ kind: 'blocker', approvalExpired: false })).toBe(true);
    expect(isDigestRef({ kind: 'result', text: 'phish' })).toBe(false);
    expect(isDigestRef({ kind: 'result', replyEventId: R1, text: 'phish' })).toBe(false);
    expect(isDigestRef({ kind: 'approval', approvalId: 'x', webLink: 'https://evil' })).toBe(false);
    expect(isDigestRef({ kind: 'approval', approvalId: 'nope' })).toBe(false);
    expect(isDigestRef({ kind: 'blocker', text: 'Re-authenticate' })).toBe(false);
    expect(isDigestRef({ kind: 'reply', text: 't' })).toBe(false);
    expect(isDigestRef('x')).toBe(false);
    expect(isDigestRef(null)).toBe(false);
  });
});
