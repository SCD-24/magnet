/**
 * runtime.instance (migration 0245) over a real Postgres: one row exists after migrate, a second
 * is refused, the read role can select it and cannot write it, and readLicense reads it.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so grants apply); skipped
 * cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import { computeKeyId } from '@magnet/service-kit';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readLicense, saveLicenseKey } from './license-status.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'platform_api_instance_test';
const LICENSE_TEST_ROLE = 'platform_api_license_test';
const ADMIN_ID = '01HZ0000000000000000000009';
// Like the service login: member of the read role and of the license role, neither inherited.
const CREATE_LICENSE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LICENSE_TEST_ROLE}') THEN
    CREATE ROLE ${LICENSE_TEST_ROLE} NOLOGIN IN ROLE platform_api_license, platform_api_reader;
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${LICENSE_TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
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
  let licensed: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    await admin.query(CREATE_ROLE_SQL);
    api = createPool(databaseUrl ?? '');
    api.on('connect', (c) => void c.query(`SET ROLE ${TEST_ROLE}`));
    await admin.query(CREATE_LICENSE_ROLE_SQL);
    licensed = createPool(databaseUrl ?? '');
    licensed.on('connect', (c) => void c.query(`SET ROLE ${LICENSE_TEST_ROLE}`));
  });
  afterAll(async () => {
    await licensed.end();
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
    const license = await readLicense({ pool: licensed }, true);
    expect(license).toMatchObject({ state: 'unregistered', keySource: 'none', maxAccounts: 1 });
    expect(await readLicense({ pool: licensed }, false)).toEqual({ state: 'unregistered' });
    // A pool without the license role cannot read the key table: license is left out, nothing throws.
    expect(await readLicense({ pool: api }, true)).toBeUndefined();
  });

  it('the read role cannot see the key table, and the license role cannot touch runtime.instance', async () => {
    await expect(api.query('SELECT license_key FROM runtime.instance_license')).rejects.toThrow(
      /permission denied/,
    );
    const c = await licensed.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE platform_api_license');
      await expect(c.query('UPDATE runtime.instance SET first_started_at = now()')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it('saves one row, replaces it, never deletes it, and readLicense reads it back', async () => {
    const writer = licensed;
    try {
      await saveLicenseKey(writer, 'mlk_first', ADMIN_ID);
      await saveLicenseKey(writer, 'mlk_second', ADMIN_ID);
      const { rows } = await admin.query<{ n: number; key_id: string; set_by: string }>(
        'SELECT count(*)::int AS n, min(key_id) AS key_id, min(set_by) AS set_by FROM runtime.instance_license',
      );
      expect(rows[0]).toEqual({ n: 1, key_id: computeKeyId('mlk_second'), set_by: ADMIN_ID });
      const license = await readLicense({ pool: writer }, true);
      // No license server URL here, so the state is unregistered; the saved key was read back.
      expect(license).toMatchObject({
        ...{ state: 'unregistered', keySource: 'settings' },
        keyId: computeKeyId('mlk_second'),
      });
      const c = await writer.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE platform_api_license');
        await expect(c.query('DELETE FROM runtime.instance_license')).rejects.toThrow(
          /permission denied/,
        );
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    } finally {
      await admin.query('DELETE FROM runtime.instance_license');
    }
  });
});
