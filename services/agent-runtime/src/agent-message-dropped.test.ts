import type { AgentMessageDroppedPayload } from '@magnet/runtime-contracts';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { recordDropped } from './agent-message-dropped.js';

const ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const SENDER = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const B = '01ARZ3NDEKTSV4RRFFQ69G5FAY';
const C = '01ARZ3NDEKTSV4RRFFQ69G5FAZ';
const REPLY = '01ARZ3NDEKTSV4RRFFQ69G5FB2';

/** An event_log stand-in that answers the once-per-message check from the events inserted so far. */
function fakeClient() {
  const stored: Record<string, unknown>[] = [];
  const query = (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (sql.startsWith('SELECT 1 FROM event_log.event')) {
      const recipient = params[2];
      const hit = stored.some(
        (p) =>
          p['messageId'] === params[1] &&
          (recipient === null || p['recipientAgentId'] === recipient),
      );
      return Promise.resolve({ rows: hit ? [{}] : [] });
    }
    stored.push(JSON.parse(params[4] as string) as Record<string, unknown>);
    return Promise.resolve({ rows: [] });
  };
  return { client: { query } as unknown as pg.PoolClient, stored };
}

const payload = (
  reason: AgentMessageDroppedPayload['reason'],
  recipientAgentId: string,
): AgentMessageDroppedPayload => ({
  ...{ reason, stage: 'delivery', userId: ID, messageId: REPLY, senderAgentId: SENDER },
  ...{ recipientAgentId, senderTaskId: ID, correlationId: ID, threadId: ID, hop: 1, limit: 0 },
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
    await recordDropped(client, () => ID, payload('guard_denied', B));
    await recordDropped(client, () => ID, payload('guard_denied', B));
    expect(stored).toHaveLength(1);
  });

  it('keeps one record per message for the limit reasons', async () => {
    const { client, stored } = fakeClient();
    await recordDropped(client, () => ID, payload('wake_limit', B));
    await recordDropped(client, () => ID, payload('wake_limit', C));
    expect(stored).toHaveLength(1);
  });
});
