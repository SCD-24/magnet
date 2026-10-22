import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import { asTenant, dbUrl, fixture, inTx } from './__fixtures__/db.js';

const PAUSE_FILE = '0055_agent_message_pause_unique.sql';

describe('0055_agent_message_pause_unique (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, PAUSE_FILE), 'utf8');

  it('creates the partial unique index and restores the trigger and FORCE RLS', () => {
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS agent_message_pause_uq');
    expect(sql).toContain("payload->>'reason' IN ('hop_limit', 'wake_limit')");
    // The key is the same five parts, in order, in the duplicate cleanup and in the index.
    const parts = [
      "coalesce(payload->>'threadId', '')",
      "payload->>'correlationId'",
      "payload->>'reason'",
      "coalesce(payload->>'messageId', '')",
      "coalesce(payload->>'recipientAgentId', '')",
    ];
    const partition = sql.slice(sql.indexOf('PARTITION BY'), sql.indexOf('ORDER BY occurred_at'));
    const indexAt = sql.indexOf('CREATE UNIQUE INDEX');
    const index = sql.slice(indexAt, sql.indexOf('WHERE type', indexAt));
    for (const text of [partition, index]) {
      const at = parts.map((p) => text.indexOf(p));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
    }
    const del = sql.indexOf('DELETE FROM event_log.event');
    expect(sql.indexOf('DISABLE TRIGGER event_no_update_delete')).toBeLessThan(del);
    expect(sql.indexOf('ENABLE TRIGGER event_no_update_delete')).toBeGreaterThan(del);
    expect(sql.indexOf('NO FORCE ROW LEVEL SECURITY')).toBeLessThan(del);
    const force = sql.indexOf('ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY');
    expect(force).toBeGreaterThan(del);
  });
});

describe.skipIf(!dbUrl)('agent.message.dropped pause uniqueness (0055, integration)', () => {
  const user = fixture('PQ0');
  const insert = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
    VALUES ($1, 'agent.message.dropped', $2::jsonb, $3, $4, 'agent-runtime', 'system')`;
  const drop = (
    reason: string,
    correlationId: string | null,
    threadId: string | null,
    messageId?: string,
    recipientAgentId?: string,
  ) =>
    JSON.stringify({
      reason,
      ...(correlationId === null ? {} : { correlationId }),
      ...(threadId === null ? {} : { threadId }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(recipientAgentId === undefined ? {} : { recipientAgentId }),
    });

  it('keeps the earliest pause per chain, leaves other drops, ON CONFLICT DO NOTHING dedupes, re-applies cleanly', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, PAUSE_FILE), 'utf8');
      // Recreate the pre-0055 state: no index, duplicates present.
      await c.query('DROP INDEX event_log.agent_message_pause_uq');
      const rows: [string, string, string][] = [
        ['1', drop('hop_limit', 'c1', 't1', 'm1'), '2026-01-02T00:00:00Z'],
        ['2', drop('hop_limit', 'c1', 't1', 'm1'), '2026-01-01T00:00:00Z'], // earliest of c1/t1/hop/m1
        ['3', drop('hop_limit', 'c1', 't1', 'm2'), '2026-01-03T00:00:00Z'], // other message: kept
        ['4', drop('wake_limit', 'c1', 't1'), '2026-01-04T00:00:00Z'], // other reason: kept
        ['5', drop('hop_limit', 'c1', 't2'), '2026-01-05T00:00:00Z'], // other thread: kept
        ['6', drop('wake_limit', 'c2', null), '2026-01-06T00:00:00Z'], // no thread: '' key
        ['7', drop('wake_limit', 'c2', null), '2026-01-07T00:00:00Z'],
        ['8', drop('fanout_limit', 'c1', 't1'), '2026-01-08T00:00:00Z'], // not a pause
        ['9', drop('fanout_limit', 'c1', 't1'), '2026-01-09T00:00:00Z'],
        ['A', drop('hop_limit', null, 't1'), '2026-01-10T00:00:00Z'], // no correlationId
        ['B', drop('hop_limit', null, 't1'), '2026-01-11T00:00:00Z'],
        ['E', drop('hop_limit', 'c3', 't1'), '2026-01-12T00:00:00Z'], // no messageId: '' key
        ['F', drop('hop_limit', 'c3', 't1'), '2026-01-13T00:00:00Z'],
        // One reply past the wake cap: one wake_limit row per held recipient.
        ['J', drop('wake_limit', 'c4', 't1', 'm1', 'rb'), '2026-01-14T00:00:00Z'],
        ['K', drop('wake_limit', 'c4', 't1', 'm1', 'rc'), '2026-01-15T00:00:00Z'], // other recipient: kept
        ['M', drop('wake_limit', 'c4', 't1', 'm1', 'rb'), '2026-01-16T00:00:00Z'], // same recipient: collapses
        ['N', drop('wake_limit', 'c4', 't1', 'm1'), '2026-01-17T00:00:00Z'], // no recipient: '' key, kept
        ['P', drop('wake_limit', 'c4', 't1', 'm1'), '2026-01-18T00:00:00Z'], // collapses into N
      ];
      await asTenant(c, user);
      for (const [suffix, payload, at] of rows) {
        await c.query(insert, [fixture(`PQ${suffix}`), payload, at, user]);
      }
      // The migrator runs without a tenant.
      await asTenant(c, '');
      await c.query(sql);
      await c.query(sql);
      await asTenant(c, user);
      const left = await c.query<{ id: string }>(
        "SELECT id FROM event_log.event WHERE user_id = $1 AND type = 'agent.message.dropped' ORDER BY occurred_at",
        [user],
      );
      expect(left.rows.map((r) => r.id)).toEqual(
        ['2', '3', '4', '5', '6', '8', '9', 'A', 'B', 'E', 'J', 'K', 'N'].map((s) =>
          fixture(`PQ${s}`),
        ),
      );
      const conflict = `INSERT INTO event_log.event (id, type, payload, occurred_at, user_id, source, trust)
        VALUES ($1, 'agent.message.dropped', $2::jsonb, now(), $3, 'agent-runtime', 'system')
        ON CONFLICT ((coalesce(payload->>'threadId', '')), (payload->>'correlationId'), (payload->>'reason'),
                     (coalesce(payload->>'messageId', '')), (coalesce(payload->>'recipientAgentId', '')))
        WHERE type = 'agent.message.dropped'
          AND payload->>'reason' IN ('hop_limit', 'wake_limit')
          AND payload->>'correlationId' IS NOT NULL
        DO NOTHING`;
      // The same message of the same chain conflicts.
      const dup = await c.query(conflict, [
        fixture('PQC'),
        drop('hop_limit', 'c1', 't1', 'm1'),
        user,
      ]);
      expect(dup.rowCount).toBe(0);
      // A different message in the same chain records its own pause.
      const other = await c.query(conflict, [
        fixture('PQD'),
        drop('hop_limit', 'c1', 't1', 'm3'),
        user,
      ]);
      expect(other.rowCount).toBe(1);
      // A messageId-less repeat is still once per chain.
      const bare = await c.query(conflict, [fixture('PQG'), drop('hop_limit', 'c3', 't1'), user]);
      expect(bare.rowCount).toBe(0);
      const fresh = await c.query(conflict, [fixture('PQH'), drop('hop_limit', 'c9', 't1'), user]);
      expect(fresh.rowCount).toBe(1);
      // The same message and recipient conflicts; another recipient of that message records its
      // own pause, and replaying that one conflicts.
      const sameRecipient = await c.query(conflict, [
        fixture('PQQ'),
        drop('wake_limit', 'c4', 't1', 'm1', 'rb'),
        user,
      ]);
      expect(sameRecipient.rowCount).toBe(0);
      const otherRecipient = await c.query(conflict, [
        fixture('PQR'),
        drop('wake_limit', 'c4', 't1', 'm1', 'rd'),
        user,
      ]);
      expect(otherRecipient.rowCount).toBe(1);
      const replay = await c.query(conflict, [
        fixture('PQS'),
        drop('wake_limit', 'c4', 't1', 'm1', 'rd'),
        user,
      ]);
      expect(replay.rowCount).toBe(0);
      const force = await c.query<{ forced: boolean; enabled: string }>(
        `SELECT c.relforcerowsecurity AS forced, t.tgenabled AS enabled FROM pg_class c
           JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = 'event_no_update_delete'
          WHERE c.oid = 'event_log.event'::regclass`,
      );
      expect(force.rows[0]).toEqual({ forced: true, enabled: 'O' });
    });
  });
});
