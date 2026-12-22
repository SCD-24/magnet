import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { recordDropped } from './agent-message-dropped.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const C = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FB2';
const OTHER = '01ARZ3NDEKTSV4RRFFQ69G5FB3';

function fakeClient() {
  const stored: Record<string, unknown>[] = [];
  const pauseKey = (p: Record<string, unknown>) =>
    [
      ...[p['threadId'] ?? '', p['correlationId'], p['reason']],
      ...[p['messageId'] ?? '', p['recipientAgentId'] ?? ''],
    ].join('|');
  const query = (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ rows: unknown[]; rowCount?: number }> => {
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      const [, messageId, recipient, reason, approvalId] = params;
      const hit = stored.some(
        (p) =>
          p['messageId'] === messageId &&
          (recipient === null || p['recipientAgentId'] === recipient) &&
          (p['reason'] !== 'taint_held' ||
            (reason === 'taint_held' && (approvalId === null || p['approvalId'] === approvalId))),
      );
      return Promise.resolve({ rows: hit ? [{}] : [] });
    }
    const body = JSON.parse(params[4] as string) as Record<string, unknown>;
    if (sql.includes('ON CONFLICT') && stored.some((p) => pauseKey(p) === pauseKey(body))) {
      return Promise.resolve({ rows: [], rowCount: 0 });
    }
    stored.push(body);
    return Promise.resolve({ rows: [], rowCount: 1 });
  };
  return { client: { query } as unknown as pg.PoolClient, stored };
}

const payload = (
  reason: AgentMessageDroppedPayload['reason'],
  recipientAgentId: string,
  extra: Partial<AgentMessageDroppedPayload> = {},
): AgentMessageDroppedPayload => ({
  ...{ reason, stage: 'delivery', userId: ID, messageId: REPLY, senderAgentId: SENDER },
  ...{ recipientAgentId, senderTaskId: ID, correlationId: ID, threadId: ID, hop: 1, limit: 0 },
  ...extra,
});

describe('recordDropped once-per-message', () => {
  it('records each recipient of one reply whose wakes were held', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('taint_held', B));
    await recordDropped(client, () => ID, payload('taint_held', C));
    expect(stored.map((p) => p['recipientAgentId'])).toEqual([B, C]);
  });

  it('records a held wake once when the same reply is processed again', async () => {
    const { client, stored } = fakeClient();
    expect(await recordDropped(client, () => ID, payload('guard_denied', B))).toBe(true);
    expect(await recordDropped(client, () => ID, payload('guard_denied', B))).toBe(false);
    expect(stored).toHaveLength(1);
  });

  it('records a secondary hold or a new taint_held approval after an earlier taint_held on the same message', async () => {
    const { client, stored } = fakeClient();
    const first = payload('taint_held', B, { approvalId: '01ARZ3NDEKTSV4RRFFQ69G5FB8' });
    const second = payload('taint_held', B, { approvalId: '01ARZ3NDEKTSV4RRFFQ69G5FB9' });
    expect(await recordDropped(client, () => ID, first)).toBe(true);
    expect(await recordDropped(client, () => ID, first)).toBe(false);
    expect(await recordDropped(client, () => ID, second)).toBe(true);
    expect(await recordDropped(client, () => ID, payload('wake_coalesced', B))).toBe(true);
    expect(await recordDropped(client, () => ID, payload('guard_unavailable', B))).toBe(false);
    expect(stored.map((p) => [p['reason'], p['approvalId']])).toEqual([
      ['taint_held', '01ARZ3NDEKTSV4RRFFQ69G5FB8'],
      ['taint_held', '01ARZ3NDEKTSV4RRFFQ69G5FB9'],
      ['wake_coalesced', undefined],
    ]);
  });

  it('keeps non-pause reasons per message (fanout_limit) and per send when no message id', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('fanout_limit', B));
    await recordDropped(client, () => ID, payload('fanout_limit', C));
    expect(stored).toHaveLength(1);
    const send = { stage: 'send' as const, messageId: undefined };
    await recordDropped(client, () => ID, payload('rate_limit', B, send));
    await recordDropped(client, () => ID, payload('rate_limit', B, send));
    expect(stored).toHaveLength(3);
  });
});

describe('recordDropped pause records (hop_limit, wake_limit)', () => {
  it('H1 the first drop inserts and reports it', async () => {
    const { client, stored } = fakeClient();
    expect(await recordDropped(client, () => ID, payload('hop_limit', B))).toBe(true);
    expect(stored).toHaveLength(1);
  });

  it('H2 the same thread, correlation, reason, message and recipient inserts nothing', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('hop_limit', B));
    expect(await recordDropped(client, () => ID, payload('hop_limit', B))).toBe(false);
    expect(stored).toHaveLength(1);
  });

  it('H2 a different recipient of a wake_limit for the same message inserts its own row', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('wake_limit', B, { heldAgentIds: [B] }));
    const other = payload('wake_limit', C, { heldAgentIds: [C] });
    expect(await recordDropped(client, () => ID, other)).toBe(true);
    expect(stored).toHaveLength(2);
    expect(stored[1]).toMatchObject({ recipientAgentId: C, heldAgentIds: [C] });
  });

  it('H2 replaying both recipients of a wake_limit adds nothing', async () => {
    const { client, stored } = fakeClient();
    for (const agent of [B, C, B, C]) {
      await recordDropped(
        client,
        () => ID,
        payload('wake_limit', agent, { heldAgentIds: [agent] }),
      );
    }
    expect(stored).toHaveLength(2);
  });

  it('H2 a different message in the same chain inserts and stores its own held agents', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('hop_limit', B, { heldAgentIds: [B] }));
    const later = payload('hop_limit', C, { messageId: OTHER, heldAgentIds: [C] });
    expect(await recordDropped(client, () => ID, later)).toBe(true);
    expect(stored).toHaveLength(2);
    expect(stored[1]).toMatchObject({ recipientAgentId: C, heldAgentIds: [C] });
  });

  it('H2 the same reply processed twice records one row', async () => {
    const { client, stored } = fakeClient();
    expect(await recordDropped(client, () => ID, payload('wake_limit', B))).toBe(true);
    expect(await recordDropped(client, () => ID, payload('wake_limit', B))).toBe(false);
    expect(stored).toHaveLength(1);
  });

  it('H2 a drop without a messageId (send stage) is once per chain and recipient', async () => {
    const { client, stored } = fakeClient();
    const send = { stage: 'send' as const, messageId: undefined };
    expect(await recordDropped(client, () => ID, payload('hop_limit', B, send))).toBe(true);
    expect(await recordDropped(client, () => ID, payload('hop_limit', B, send))).toBe(false);
    expect(stored).toHaveLength(1);
  });

  it('H3 another reason, correlation or thread each insert', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('hop_limit', B));
    expect(await recordDropped(client, () => ID, payload('wake_limit', B))).toBe(true);
    const corr = payload('hop_limit', B, { correlationId: OTHER });
    expect(await recordDropped(client, () => ID, corr)).toBe(true);
    const thread = payload('hop_limit', B, { threadId: OTHER });
    expect(await recordDropped(client, () => ID, thread)).toBe(true);
    expect(stored).toHaveLength(4);
  });

  it('H4 without a correlation id a limit drop falls back to the per-message check', async () => {
    const { client, stored } = fakeClient();
    const bare = payload('hop_limit', B, { stage: 'send', correlationId: undefined });
    await recordDropped(client, () => ID, bare);
    await recordDropped(client, () => ID, bare);
    expect(stored).toHaveLength(1);
  });

  it('H5 the record carries the real limit, the held recipient and every held agent', async () => {
    const { client, stored } = fakeClient();
    const held = { limit: 3, heldAgentIds: [B, C] };
    await recordDropped(client, () => ID, payload('hop_limit', B, held));
    expect(stored[0]).toMatchObject({ limit: 3, recipientAgentId: B, heldAgentIds: [B, C] });
  });
});
