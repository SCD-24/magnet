import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { listen, post, threadId, userId } from './messages-harness.js';

describe.skipIf(!process.env.DATABASE_URL)('POST /v1/messages (db)', () => {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let server: Server;
  beforeAll(async () => {
    server = await listen(pool);
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await pool.end();
  });

  it('202 and stores the event', async () => {
    const res = await post(server, { threadId, text: ' hi @bot @bot ' });
    expect(res.status).toBe(202);
    const { eventId } = (await res.json()) as { eventId: string };
    const rows = await withUserContext(pool, userId, async (c) => {
      const r = await c.query(
        'SELECT type, payload, source, trust FROM event_log.event WHERE id=$1',
        [eventId],
      );
      return r.rows as {
        type: string;
        payload: Record<string, unknown>;
        source: string;
        trust: string;
      }[];
    });
    expect(rows[0]?.type).toBe('message.received');
    expect(rows[0]?.payload).toEqual({ threadId, text: 'hi @bot @bot', mentions: ['bot'] });
    expect(rows[0]?.trust).toBe('user');
  });
});
