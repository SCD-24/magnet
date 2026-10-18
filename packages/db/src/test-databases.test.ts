import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { dbUrl } from './__fixtures__/db.js';
import {
  dropDatabases,
  dropRunDatabases,
  prepareTestDatabases,
  testDbName,
} from './test-databases.js';

const IDENTIFIER_LIMIT = 63;
/** Provisioning migrates a template database, which is slow while the whole gate runs. */
const PROVISION_TIMEOUT_MS = 30_000;

describe('testDbName', () => {
  it('joins base and slug', () => {
    expect(testDbName('magnet', 'db')).toBe('magnet_test_db');
  });

  it('sanitizes the slug to [a-z0-9_]', () => {
    expect(testDbName('magnet', '@Magnet/Db-1')).toBe('magnet_test__magnet_db_1');
  });

  it('includes a sanitized runId', () => {
    expect(testDbName('magnet', 'db', 'Ab-1')).toBe('magnet_test_ab_1_db');
    expect(testDbName('magnet', 'template', 'r1')).toBe('magnet_test_r1_template');
  });

  it('caps the name at the identifier limit', () => {
    expect(testDbName('magnet', 'x'.repeat(100))).toHaveLength(IDENTIFIER_LIMIT);
  });
});

describe('prepareTestDatabases name checks', () => {
  it('refuses slugs that collide after sanitizing, before connecting', async () => {
    await expect(
      prepareTestDatabases('postgres://u@127.0.0.1:1/magnet', ['a-b', 'a_b']),
    ).rejects.toThrow('collision');
  });

  it('refuses a slug that names the template', async () => {
    await expect(
      prepareTestDatabases('postgres://u@127.0.0.1:1/magnet', ['template']),
    ).rejects.toThrow('collision');
  });
});

describe('dropRunDatabases prefix check', () => {
  it('refuses a run prefix the identifier limit would truncate, before connecting', async () => {
    await expect(
      dropRunDatabases(`postgres://u@127.0.0.1:1/${'b'.repeat(IDENTIFIER_LIMIT)}`, 'r1'),
    ).rejects.toThrow('identifier limit');
  });
});

describe.skipIf(!dbUrl)('dropRunDatabases', () => {
  it(
    'removes every database of the run',
    async () => {
      const runId = `it${Date.now().toString(36)}`;
      const base = new URL(dbUrl).pathname.slice(1);
      const prefix = testDbName(base, '', runId);
      const admin = new pg.Client({ connectionString: dbUrl });
      await admin.connect();
      try {
        await prepareTestDatabases(dbUrl, ['x'], runId);
        const sql = 'SELECT datname FROM pg_database WHERE starts_with(datname, $1)';
        expect((await admin.query(sql, [prefix])).rowCount).toBe(2);
        await dropRunDatabases(dbUrl, runId);
        expect((await admin.query(sql, [prefix])).rowCount).toBe(0);
      } finally {
        await dropRunDatabases(dbUrl, runId);
        await admin.end();
      }
    },
    PROVISION_TIMEOUT_MS,
  );
});

describe.skipIf(!dbUrl)('prepareTestDatabases', () => {
  const slugs = ['itest_a', 'itest_b'];
  afterAll(async () => {
    const base = new URL(dbUrl).pathname.slice(1);
    await dropDatabases(
      dbUrl,
      [...slugs, 'template'].map((slug) => testDbName(base, slug)),
    );
  });

  it(
    'creates migrated, isolated copies',
    async () => {
      const urls = await prepareTestDatabases(dbUrl, slugs);
      const [a, b] = slugs.map((slug) => new pg.Client({ connectionString: urls[slug] }));
      if (!a || !b) throw new Error('clients missing');
      await Promise.all([a.connect(), b.connect()]);
      try {
        const exists = await a.query("SELECT to_regclass('scheduling.routine') AS t");
        expect(exists.rows[0].t).not.toBeNull();
        await a.query('CREATE TABLE public.isolation_probe (id int)');
        const other = await b.query("SELECT to_regclass('public.isolation_probe') AS t");
        expect(other.rows[0].t).toBeNull();
      } finally {
        await Promise.all([a.end(), b.end()]);
      }
    },
    PROVISION_TIMEOUT_MS,
  );
});
