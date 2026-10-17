import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { migrationsDir } from './migrate.js';
import {
  A,
  B,
  PG_INSUFFICIENT_PRIVILEGE,
  asTenant,
  dbUrl,
  expectDenied,
  fixture,
  inTx,
} from './__fixtures__/db.js';

const USER_SQL = 'INSERT INTO registry."user" (id, username) VALUES ($1, $2)';
const AGENT_SQL = `INSERT INTO registry.agent (id, owner_id, status) VALUES ($1, $2, 'active')`;
const SETTINGS_SQL = `INSERT INTO computer.agent_settings (user_id, agent_id, isolated, shared_enabled)
  VALUES ($1, $2, $3, $4)`;
const EVENT_INSERT = `INSERT INTO event_log.event (id, agent_id, type, payload, occurred_at, user_id, source, trust)
  VALUES ($1, $2, $3, '{}', now(), $4, $5, $6)`;

const a1 = fixture('A1');
const b1 = fixture('B1');

/** Seed users A and B, agent a1 owned by A and b1 owned by B (as the migrator). */
async function seed(c: pg.Client): Promise<void> {
  await asTenant(c, A);
  await c.query(USER_SQL, [A, `cs-${A}`]);
  await c.query(AGENT_SQL, [a1, A]);
  await asTenant(c, B);
  await c.query(USER_SQL, [B, `cs-${B}`]);
  await c.query(AGENT_SQL, [b1, B]);
  await asTenant(c, A);
}

describe('0042_computer_settings_owner (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0042_computer_settings_owner.sql'), 'utf8');

  it('moves the settings write grants from platform_api_computer to computer_service', () => {
    expect(sql).toContain(
      'GRANT SELECT, INSERT, UPDATE ON computer.agent_settings TO computer_service;',
    );
    expect(sql).toContain(
      'REVOKE INSERT, UPDATE ON computer.agent_settings FROM platform_api_computer;',
    );
    expect(sql).toContain('REVOKE INSERT ON event_log.event FROM platform_api_computer;');
    expect(sql).toContain(
      'DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;',
    );
    expect(sql).toContain("'computer.settings_changed'");
  });
});

describe('0037_computer_agent_settings (static)', () => {
  const sql = readFileSync(resolve(migrationsDir, '0037_computer_agent_settings.sql'), 'utf8');

  it('enables and forces row level security and is re-runnable', () => {
    expect(sql).toContain('ALTER TABLE computer.agent_settings ENABLE ROW LEVEL SECURITY;');
    expect(sql).toContain('ALTER TABLE computer.agent_settings FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS computer.agent_settings');
    expect(sql).toContain('DROP POLICY IF EXISTS tenant_isolation ON computer.agent_settings;');
  });
});

describe.skipIf(!dbUrl)('computer.agent_settings (0037, integration)', () => {
  it('re-applies cleanly on top of an already migrated database', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0037_computer_agent_settings.sql'), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });

  it('defaults to shared with no opt-in and lets computer_service write', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query('INSERT INTO computer.agent_settings (user_id, agent_id) VALUES ($1, $2)', [
        A,
        a1,
      ]);
      const row = await c.query<{ isolated: boolean; shared_enabled: boolean; version: number }>(
        'SELECT isolated, shared_enabled, version FROM computer.agent_settings',
      );
      expect(row.rows).toEqual([{ isolated: false, shared_enabled: false, version: 1 }]);
      await c.query(
        'UPDATE computer.agent_settings SET isolated = true, version = version + 1 WHERE agent_id = $1',
        [a1],
      );
    });
  });

  it("hides A's settings from B and refuses B's writes for A or A's agent", async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(SETTINGS_SQL, [A, a1, true, false]);
      await c.query('RESET ROLE');
      await asTenant(c, B);
      await c.query('SET LOCAL ROLE computer_service');
      expect((await c.query('SELECT 1 FROM computer.agent_settings')).rowCount).toBe(0);
      const upd = await c.query('UPDATE computer.agent_settings SET isolated = false');
      expect(upd.rowCount).toBe(0);
      await expectDenied(c, SETTINGS_SQL, [A, a1, false, false], PG_INSUFFICIENT_PRIVILEGE);
      await expectDenied(c, SETTINGS_SQL, [B, a1, false, false], PG_INSUFFICIENT_PRIVILEGE);
      await c.query(SETTINGS_SQL, [B, b1, false, true]);
    });
  });

  it('keeps platform_api_reader and platform_api_computer read-only', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query(SETTINGS_SQL, [A, a1, true, true]);
      for (const role of ['platform_api_reader', 'platform_api_computer']) {
        await c.query(`SET LOCAL ROLE ${role}`);
        expect((await c.query('SELECT 1 FROM computer.agent_settings')).rowCount).toBe(1);
        await expectDenied(c, SETTINGS_SQL, [A, a1, false, false], PG_INSUFFICIENT_PRIVILEGE);
        await expectDenied(
          c,
          'UPDATE computer.agent_settings SET isolated = false',
          [],
          PG_INSUFFICIENT_PRIVILEGE,
        );
        await c.query('RESET ROLE');
      }
    });
  });

  it('lets computer_service append only system computer-runtime settings events', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE computer_service');
      await c.query(EVENT_INSERT, [
        fixture('E1'),
        a1,
        'computer.settings_changed',
        A,
        'computer-runtime',
        'system',
      ]);
      for (const [id, type, source, trust] of [
        ['E2', 'computer.settings_changed', 'platform-api', 'user'],
        ['E3', 'computer.settings_changed', 'computer-runtime', 'user'],
        ['E4', 'task.created', 'computer-runtime', 'system'],
      ] as const) {
        await expectDenied(
          c,
          EVENT_INSERT,
          [fixture(id), a1, type, A, source, trust],
          PG_INSUFFICIENT_PRIVILEGE,
        );
      }
    });
  });

  it('stops platform_api_computer from appending any event', async () => {
    await inTx(async (c) => {
      await seed(c);
      await c.query('SET LOCAL ROLE platform_api_computer');
      await expectDenied(
        c,
        EVENT_INSERT,
        [fixture('E5'), a1, 'computer.settings_changed', A, 'platform-api', 'user'],
        PG_INSUFFICIENT_PRIVILEGE,
      );
    });
  });

  it('re-applies 0042 cleanly, twice in a row', async () => {
    await inTx(async (c) => {
      const sql = readFileSync(resolve(migrationsDir, '0042_computer_settings_owner.sql'), 'utf8');
      await c.query(sql);
      await c.query(sql);
    });
  });
});
