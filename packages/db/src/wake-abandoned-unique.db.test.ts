// Integration half of wake-abandoned-unique.test.ts; needs DATABASE_URL (test:integration).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  asTenant,
  dbUrl,
  fixture,
  inTx,
  lockMigrationDdl,
  reapplyMigrationSql,
} from './__fixtures__/db.js';

const FILE = '0224_wake_abandoned_unique.sql';

/** The insert the runtime issues (services/agent-runtime/src/event-log-alerts.ts). */
const CONFLICT_INSERT = `INSERT INTO event_log.event
  (id, agent_id, task_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1::text, $2::text, NULL, 'agent_wake.event_abandoned', $3::jsonb, now(), $4::text,
          'agent-runtime', 'system')
  ON CONFLICT ((payload->>'eventId'), (payload->>'subscriber'), user_id,
               (coalesce(agent_id::text, '')))
  WHERE type = 'agent_wake.event_abandoned'
  DO NOTHING`;

const note = (eventId: string, subscriber = 'room-reply'): string =>
  JSON.stringify({ subscriber, code: 'Unavailable', eventId, attempts: 3, ageMs: 1 });

describe.skipIf(!dbUrl)('agent_wake.event_abandoned uniqueness (0224, integration)', () => {
  const user = fixture('WK1');
  const other = fixture('WK2');
  const agentA = fixture('WKA');
  const agentB = fixture('WKB');

  it('ON CONFLICT DO NOTHING keeps one note per event, subscriber, tenant and agent', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      const run = async (id: string, agent: string | null, payload: string, u = user) =>
        (await c.query(CONFLICT_INSERT, [fixture(id), agent, payload, u])).rowCount;
      expect(await run('WK01', agentA, note('E1'))).toBe(1);
      expect(await run('WK02', agentA, note('E1'))).toBe(0); // replay
      expect(await run('WK03', agentB, note('E1'))).toBe(1); // other agent
      expect(await run('WK04', agentA, note('E2'))).toBe(1); // other event
      expect(await run('WK05', agentA, note('E1', 'other-sub'))).toBe(1); // other subscriber
      expect(await run('WK06', null, note('E1'))).toBe(1); // no agent: '' key
      expect(await run('WK07', null, note('E1'))).toBe(0); // NULL agents still conflict
      await asTenant(c, other);
      expect(await run('WK08', agentA, note('E1'), other)).toBe(1); // other tenant
    });
  });

  it('works for runtime_service in the tenant context', async () => {
    await inTx(async (c) => {
      await asTenant(c, user);
      await c.query('SET LOCAL ROLE runtime_service');
      const args = (id: string): unknown[] => [fixture(id), agentA, note('ER'), user];
      expect((await c.query(CONFLICT_INSERT, args('WK11'))).rowCount).toBe(1);
      expect((await c.query(CONFLICT_INSERT, args('WK12'))).rowCount).toBe(0);
    });
  });

  it('keeps the earliest duplicate, spares other types, restores the trigger, re-applies', async () => {
    await inTx(async (c) => {
      await lockMigrationDdl(c);
      const sql = readFileSync(resolve(migrationsDir, FILE), 'utf8');
      // Recreate the pre-0224 state: no index, duplicates present.
      await c.query('DROP INDEX event_log.agent_wake_abandoned_uq');
      const insert = `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
        VALUES ($1, $2, $3, $4::jsonb, $5, $6, 'agent-runtime', 'system')`;
      const wake = 'agent_wake.event_abandoned';
      const rows: [string, string | null, string, string, string][] = [
        ['1', agentA, wake, note('D1'), '2026-01-02T00:00:00Z'],
        ['2', agentA, wake, note('D1'), '2026-01-01T00:00:00Z'], // earliest: kept
        ['3', agentB, wake, note('D1'), '2026-01-03T00:00:00Z'], // other agent: kept
        ['4', null, wake, note('D1'), '2026-01-04T00:00:00Z'],
        ['5', null, wake, note('D1'), '2026-01-05T00:00:00Z'], // collapses into 4
        ['6', agentA, wake, note('D1', 'x'), '2026-01-06T00:00:00Z'], // other subscriber: kept
        ['7', agentA, 'room.no_target', note('D1'), '2026-01-07T00:00:00Z'], // other type: kept
        ['8', agentA, 'room.no_target', note('D1'), '2026-01-08T00:00:00Z'],
      ];
      await asTenant(c, user);
      for (const [s, agent, type, payload, at] of rows) {
        await c.query(insert, [fixture(`WD${s}`), agent, type, payload, at, user]);
      }
      // The migrator runs without a tenant.
      await asTenant(c, '');
      await reapplyMigrationSql(c, sql);
      await reapplyMigrationSql(c, sql);
      await asTenant(c, user);
      const left = await c.query<{ id: string }>(
        `SELECT id FROM event_log.event WHERE user_id = $1 AND id LIKE '%WD_' ORDER BY occurred_at`,
        [user],
      );
      expect(left.rows.map((r) => r.id)).toEqual(
        ['2', '3', '4', '6', '7', '8'].map((s) => fixture(`WD${s}`)),
      );
      const state = await c.query<{ forced: boolean; enabled: string; indexed: boolean }>(
        `SELECT c.relforcerowsecurity AS forced, t.tgenabled AS enabled,
                to_regclass('event_log.agent_wake_abandoned_uq') IS NOT NULL AS indexed
           FROM pg_class c
           JOIN pg_trigger t ON t.tgrelid = c.oid AND t.tgname = 'event_no_update_delete'
          WHERE c.oid = 'event_log.event'::regclass`,
      );
      expect(state.rows[0]).toEqual({ forced: true, enabled: 'O', indexed: true });
    });
  });
});
