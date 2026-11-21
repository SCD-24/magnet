import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { dbUrl } from './__fixtures__/db.js';
import { dropRunDatabases, prepareTestDatabases, testDbName } from './test-databases.js';

/**
 * Provisioning migrates a template database, which is slow while the whole gate runs. Dropping
 * one right after that waits for the server to finish with it (autovacuum), so cleanup shares it.
 */
const PROVISION_TIMEOUT_MS = 30_000;

/** Unique per run, so this file only ever drops databases it provisioned itself. */
const newRunId = (): string => randomUUID().slice(0, 8);

describe.skipIf(!dbUrl)('dropRunDatabases', () => {
  it(
    'removes every database of the run',
    async () => {
      const runId = newRunId();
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
  const runId = newRunId();
  afterAll(async () => {
    await dropRunDatabases(dbUrl, runId);
  }, PROVISION_TIMEOUT_MS);

  it(
    'creates migrated, isolated copies',
    async () => {
      const urls = await prepareTestDatabases(dbUrl, slugs, runId);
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
