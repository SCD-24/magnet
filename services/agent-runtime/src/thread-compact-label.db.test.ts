import { withUserContext } from '@magnet/db';
import pg from 'pg';
import { monotonicFactory } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { threadCompactActivities } from './thread-compact-record.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const TIMEOUT_MS = 30_000;
const ulid = monotonicFactory();

const OLD_UPSERT = `INSERT INTO runtime.thread_state AS s
    (thread_id, user_id, agent_id, summary, summary_until)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (user_id, thread_id) DO UPDATE SET summary = EXCLUDED.summary,
    summary_until = EXCLUDED.summary_until, version = s.version + 1, updated_at = now()
  WHERE s.user_id = EXCLUDED.user_id
    AND (s.summary_until IS NULL OR s.summary_until < EXCLUDED.summary_until)
  RETURNING s.thread_id`;

const READER_RULE = `(summary_taint IS NOT NULL AND summary_until IS NOT NULL
  AND summary_taint_until IS NOT DISTINCT FROM summary_until)`;

describe.skipIf(!DATABASE_URL)('summary label binding against postgres', () => {
  const admin = new pg.Pool({ connectionString: DATABASE_URL });
  const runtime = new pg.Pool({ connectionString: DATABASE_URL });
  runtime.on('connect', (c) => void c.query('SET ROLE runtime_service'));
  const [userId, agentId] = [ulid(), ulid()];
  const acts = threadCompactActivities({ pool: runtime, newId: ulid });
  const [t1, t2, t3] = ['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z', '2026-01-04T00:00:00Z'];

  beforeAll(async () => {
    await withUserContext(admin, userId, async (c) => {
      await c.query('INSERT INTO registry."user" (id, username) VALUES ($1, $2)', [
        userId,
        `l-${userId}`,
      ]);
      await c.query(`INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`, [
        agentId,
        userId,
      ]);
    });
  }, TIMEOUT_MS);

  afterAll(async () => {
    await runtime.end();
    await admin.end();
  });

  const record = (thread: string, summary: string, summaryUntil: string) =>
    acts.recordThreadSummary({
      ...{ userId, threadId: thread, agentId, room: false, taint: [] as string[] },
      ...{ summary, summaryUntil, turnCount: 3 },
    });

  const oldRuntimeWrite = (thread: string, summary: string, until: string) =>
    withUserContext(runtime, userId, (c) =>
      c.query(OLD_UPSERT, [thread, userId, agentId, summary, until]),
    );

  const usable = (thread: string) =>
    withUserContext(admin, userId, async (c) => {
      const r = await c.query<{ usable: boolean }>(
        `SELECT ${READER_RULE} AS usable FROM runtime.thread_state WHERE thread_id = $1`,
        [thread],
      );
      return r.rows[0]?.usable;
    });

  it(
    'keeps the label usable after the new upsert and unusable after the previous runtime writes',
    async () => {
      const thread = ulid();
      expect(await record(thread, 'first', t1)).toEqual({ recorded: true });
      expect(await usable(thread)).toBe(true);
      expect(await record(thread, 'second', t2)).toEqual({ recorded: true });
      expect(await usable(thread)).toBe(true);
      const stale = await oldRuntimeWrite(thread, 'old runtime', t3);
      expect(stale.rows).toHaveLength(1);
      expect(await usable(thread)).toBe(false);
      expect(await record(thread, 'third', '2026-01-05T00:00:00Z')).toEqual({ recorded: true });
      expect(await usable(thread)).toBe(true);
    },
    TIMEOUT_MS,
  );

  it(
    'leaves a row written only by the previous runtime without a usable label',
    async () => {
      const thread = ulid();
      await oldRuntimeWrite(thread, 'old', t1);
      expect(await usable(thread)).toBe(false);
    },
    TIMEOUT_MS,
  );
});
