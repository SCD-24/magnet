/**
 * runtime.instance (migration 0245) over a real Postgres: one row exists after migrate, a second
 * is refused, the read role can select it and cannot write it, and readLicense reads it.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so grants apply); skipped
 * cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readLicense } from './license-status.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'platform_api_instance_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_reader;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;

describe.skipIf(databaseUrl === undefined)('instance license row (requires DATABASE_URL)', () => {
  let admin: pg.Pool;
  let api: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
  });
  afterAll(async () => {
    await api.end();
    await admin.end();
  });

  it('has exactly one row with a uuid and a start time', async () => {
    const { rows } = await admin.query<{ n: number; id: string; started: Date }>(
      'SELECT count(*)::int AS n, min(instance_id::text) AS id, min(first_started_at) AS started FROM runtime.instance',
    );
    expect(rows[0]?.n).toBe(1);
    expect(rows[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(rows[0]?.started.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('refuses a second row, and migrate again keeps the id', async () => {
    const before = await admin.query('SELECT instance_id FROM runtime.instance');
    await expect(
      admin.query('INSERT INTO runtime.instance (singleton) VALUES (false)'),
    ).rejects.toThrow();
    await expect(
      admin.query('INSERT INTO runtime.instance (singleton) VALUES (true)'),
    ).rejects.toThrow();
    await migrate(databaseUrl ?? '');
    const after = await admin.query('SELECT instance_id FROM runtime.instance');
    expect(after.rows).toEqual(before.rows);
  });

  it('lets the read role select it and refuses every write', async () => {
    const { rows } = await api.query('SELECT instance_id FROM runtime.instance');
    expect(rows).toHaveLength(1);
    await expect(
      api.query('UPDATE runtime.instance SET instance_id = gen_random_uuid()'),
    ).rejects.toThrow(/permission denied/);
    await expect(api.query('DELETE FROM runtime.instance')).rejects.toThrow(/permission denied/);
    await expect(
      api.query('INSERT INTO runtime.instance (singleton) VALUES (true)'),
    ).rejects.toThrow();
  });

  it('feeds readLicense through the read role', async () => {
    const license = await readLicense({ pool: api }, true);
    expect(license).toMatchObject({ state: 'trial', keySource: 'environment' });
    expect(await readLicense({ pool: api }, false)).toEqual({ state: 'trial' });
  });
});
