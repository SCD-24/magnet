import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { appendVersion, getVersion, listVersions } from './skill-versions.js';
import { A, B, asTenant, dbUrl, inTx } from './__fixtures__/db.js';

const WRITER = 'platform_api_skills';
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

/** The caller's part of the contract: take the per-user lock, then append. */
async function appendAs(
  c: pg.ClientBase,
  user: string,
  key: string,
  instructions: string,
  origin: 'user' | 'rollback' = 'user',
): Promise<number> {
  await c.query(LOCK_SQL, [`skills:${user}`]);
  const row = await appendVersion(c, {
    key,
    name: 'Name',
    description: 'Desc',
    instructions,
    origin,
  });
  return row.version;
}

describe.skipIf(!dbUrl)('runtime.skill_version helpers (integration)', () => {
  it('numbers versions 1, 2, 3 per (user, key)', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      expect(await appendAs(c, A, 'k', 'one')).toBe(1);
      expect(await appendAs(c, A, 'k', 'two')).toBe(2);
      expect(await appendAs(c, A, 'k', 'three', 'rollback')).toBe(3);
    });
  });

  it('lists versions newest first and returns one by number', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      await appendAs(c, A, 'k', 'one');
      await appendAs(c, A, 'k', 'two');
      await appendAs(c, A, 'k', 'three', 'rollback');
      const listed = await listVersions(c, 'k');
      expect(listed.map((v) => [v.version, v.instructions, v.origin])).toEqual([
        [3, 'three', 'rollback'],
        [2, 'two', 'user'],
        [1, 'one', 'user'],
      ]);
      expect(await getVersion(c, 'k', 2)).toMatchObject({ version: 2, instructions: 'two' });
      expect(await getVersion(c, 'k', 9)).toBeUndefined();
    });
  });

  it('numbers each key independently', async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      await appendAs(c, A, 'a', 'a1');
      await appendAs(c, A, 'a', 'a2');
      expect(await appendAs(c, A, 'b', 'b1')).toBe(1);
      expect((await listVersions(c, 'a')).map((v) => v.version)).toEqual([2, 1]);
      expect((await listVersions(c, 'b')).map((v) => v.version)).toEqual([1]);
    });
  });

  it("hides another tenant's versions and numbers its own from 1", async () => {
    await inTx(async (c) => {
      await asTenant(c, A);
      await c.query(`SET LOCAL ROLE ${WRITER}`);
      await appendAs(c, A, 'k', 'a1');
      await appendAs(c, A, 'k', 'a2');
      await asTenant(c, B);
      expect(await listVersions(c, 'k')).toEqual([]);
      expect(await getVersion(c, 'k', 1)).toBeUndefined();
      expect(await appendAs(c, B, 'k', 'b1')).toBe(1);
      expect((await listVersions(c, 'k')).map((v) => v.instructions)).toEqual(['b1']);
    });
  });
});
