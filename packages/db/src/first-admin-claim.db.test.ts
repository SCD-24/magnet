import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, seed, signUpPending, statuses } from './__fixtures__/account-cap.js';
import { dbUrl, fixture } from './__fixtures__/db.js';
import { dropRunDatabases, prepareTestDatabases } from './test-databases.js';

/**
 * The rule under test looks at the WHOLE of registry."user" ("the only account of the install"), so
 * these tests need an install with no other users. The shared test database never is: files that
 * run in parallel commit users that own agents, which a test cannot delete (agent_owner_id_fkey).
 * So the file works on its own migrated copy of the database, dropped afterwards. Provisioning
 * migrates a template, which is slow while the whole gate runs.
 */
const PROVISION_TIMEOUT_MS = 120_000;
const SLUG = 'first_admin';
/** Unique per run, so this file only ever drops databases it provisioned itself. */
const runId = randomUUID().slice(0, 8);
let ownUrl = '';

/** Run `fn` on the file's own database inside a transaction that is always rolled back. */
async function inTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  const c = new pg.Client({ connectionString: ownUrl });
  await c.connect();
  try {
    await c.query('BEGIN');
    await fn(c);
  } finally {
    await c.query('ROLLBACK');
    await c.end();
  }
}

const CLAIM = 'SELECT registry.claim_first_admin($1) AS held';
const IS_FIRST = 'SELECT registry.is_first_admin($1) AS held';

/** claim_first_admin as registry_service, the role Agent Registry connects as. */
async function claim(c: pg.Client, s: string): Promise<boolean> {
  const res = await as(c, 'registry_service', () =>
    c.query<{ held: boolean }>(CLAIM, [fixture(s)]),
  );
  return res.rows[0]?.held === true;
}

async function isFirst(c: pg.Client, s: string): Promise<boolean> {
  const res = await as(c, 'registry_service', () =>
    c.query<{ held: boolean }>(IS_FIRST, [fixture(s)]),
  );
  return res.rows[0]?.held === true;
}

/** The claim row, read as registry_owner (the table is FORCE RLS). */
async function claimRows(c: pg.Client): Promise<string[]> {
  const res = await as(c, 'registry_owner', () =>
    c.query<{ user_id: string }>('SELECT user_id FROM registry.first_admin_claim'),
  );
  return res.rows.map((r) => r.user_id);
}

/** The install is empty inside the test transaction: the file's own database starts with no users. */
async function emptyInstall(c: pg.Client): Promise<void> {
  await as(c, 'registry_owner', async () => {
    await c.query('DELETE FROM registry.first_admin_claim');
    await c.query('DELETE FROM registry."user"');
  });
}

describe.skipIf(!dbUrl)('local-mode first administrator claim (0327) (integration)', () => {
  beforeAll(async () => {
    ownUrl = (await prepareTestDatabases(dbUrl, [SLUG], runId))[SLUG] ?? '';
    if (!ownUrl) throw new Error('no database url for the first-admin tests');
  }, PROVISION_TIMEOUT_MS);

  afterAll(async () => {
    await dropRunDatabases(dbUrl, runId);
  }, PROVISION_TIMEOUT_MS);

  it('the first account takes the claim and is approved; a second account never does', async () => {
    await inTx(async (c) => {
      await emptyInstall(c);
      await signUpPending(c, '1');
      expect(await statuses(c, ['1'])).toEqual(['pending']);
      expect(await claim(c, '1')).toBe(true);
      expect(await statuses(c, ['1'])).toEqual(['approved']);
      expect(await isFirst(c, '1')).toBe(true);

      await signUpPending(c, '2');
      expect(await claim(c, '2')).toBe(false);
      expect(await isFirst(c, '2')).toBe(false);
      expect(await statuses(c, ['2'])).toEqual(['pending']);
      expect(await claimRows(c)).toEqual([fixture('1')]);
      // The holder keeps answering true and nothing is written again.
      expect(await claim(c, '1')).toBe(true);
      expect(await claimRows(c)).toEqual([fixture('1')]);
    });
  });

  it('a later account cannot take the claim even when the first account is rejected or gone', async () => {
    await inTx(async (c) => {
      await emptyInstall(c);
      await signUpPending(c, '1');
      expect(await claim(c, '1')).toBe(true);
      // The first user is erased: the claim row stays (no foreign key) and stays theirs.
      await as(c, 'registry_owner', () =>
        c.query('DELETE FROM registry."user" WHERE id = $1', [fixture('1')]),
      );
      expect(await claimRows(c)).toEqual([fixture('1')]);
      await signUpPending(c, '2');
      expect(await claim(c, '2')).toBe(false);
      expect(await statuses(c, ['2'])).toEqual(['pending']);
    });
  });

  it('refuses the claim when any other account exists, whatever its status', async () => {
    await inTx(async (c) => {
      for (const status of ['pending', 'approved', 'rejected', 'suspended']) {
        await c.query('SAVEPOINT s');
        await emptyInstall(c);
        await seed(c, '1', status, '2020-01-01Z');
        await signUpPending(c, '2');
        expect(await claim(c, '2'), status).toBe(false);
        expect(await claimRows(c), status).toEqual([]);
        expect(await statuses(c, ['2']), status).toEqual(['pending']);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    });
  });

  it('does not claim for a rejected or suspended only account, or an unknown user', async () => {
    await inTx(async (c) => {
      for (const status of ['rejected', 'suspended']) {
        await c.query('SAVEPOINT s');
        await emptyInstall(c);
        await seed(c, '1', status, '2020-01-01Z');
        expect(await claim(c, '1'), status).toBe(false);
        expect(await statuses(c, ['1']), status).toEqual([status]);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
      await emptyInstall(c);
      expect(await claim(c, '9')).toBe(false);
      expect(await claimRows(c)).toEqual([]);
    });
  });

  it('keeps one row at most and no role but registry_owner can read or write it', async () => {
    await inTx(async (c) => {
      await emptyInstall(c);
      await signUpPending(c, '1');
      expect(await claim(c, '1')).toBe(true);
      await c.query('SAVEPOINT dup');
      await expect(
        as(c, 'registry_owner', () =>
          c.query('INSERT INTO registry.first_admin_claim (user_id) VALUES ($1)', [fixture('2')]),
        ),
      ).rejects.toMatchObject({ code: '23505' });
      await c.query('ROLLBACK TO SAVEPOINT dup');
      for (const role of ['registry_service', 'platform_api_reader']) {
        await c.query('SAVEPOINT d');
        await expect(
          as(c, role, () => c.query('SELECT * FROM registry.first_admin_claim')),
        ).rejects.toMatchObject({ code: '42501' });
        await c.query('ROLLBACK TO SAVEPOINT d');
      }
    });
  });
});
