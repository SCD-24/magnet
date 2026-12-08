/**
 * runtime.skill_version written by the skill store over real Postgres RLS: every write to
 * user_skills appends a version in the same transaction, a rollback appends a new version with
 * the old text, deleting a custom skill leaves its history readable, and another user never sees
 * the history.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import { builtinSkill } from '@magnet/api-contract/skills';
import { createPool, getVersion, listVersions, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCustom,
  deleteSkill,
  resetBuiltins,
  saveOverride,
  updateCustom,
} from './skills-store.js';

const databaseUrl = process.env.DATABASE_URL;
const V1 = { name: 'Versioned', description: 'First.', instructions: 'One.' };
const V2 = { ...V1, instructions: 'Two.' };
const OVERRIDE = { name: 'research', description: 'Look it up.', instructions: 'Cite.' };

/** A pool whose connections act as `role`. */
function poolAs(role: string): pg.Pool {
  const pool = createPool(databaseUrl ?? '');
  pool.on('connect', (c) => void c.query(`SET ROLE ${role}`));
  return pool;
}

describe.skipIf(databaseUrl === undefined)('skill versions (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  let admin: pg.Pool;
  let api: pg.Pool;
  const as = <T>(user: string, fn: (c: pg.PoolClient) => Promise<T>) =>
    withUserContext(api, user, fn);
  const history = (user: string, key: string) =>
    as(user, (c) => listVersions(c, key)).then((rows) =>
      rows.map((r) => [r.version, r.origin, r.instructions]),
    );

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    admin = createPool(databaseUrl ?? '');
    api = poolAs('platform_api_skills');
  });
  afterAll(async () => {
    if (admin !== undefined) {
      for (const table of ['user_skills', 'skill_version']) {
        await admin.query(`DELETE FROM runtime.${table} WHERE user_id = ANY($1)`, [[userA, userB]]);
      }
    }
    await Promise.all([admin?.end(), api?.end()]);
  });

  it('create appends v1, edit v2, rollback to v1 appends v3 with the v1 text', async () => {
    await as(userA, (c) => createCustom(c, userA, V1));
    await as(userA, (c) => updateCustom(c, userA, 'versioned', V2));
    const v1 = await as(userA, (c) => getVersion(c, 'versioned', 1));
    expect(v1?.instructions).toBe(V1.instructions);
    await as(userA, (c) => updateCustom(c, userA, 'versioned', V1, 'rollback'));
    expect(await history(userA, 'versioned')).toEqual([
      [3, 'rollback', 'One.'],
      [2, 'user', 'Two.'],
      [1, 'user', 'One.'],
    ]);
  });

  it('appends reset versions with the default text for a built-in override', async () => {
    const def = builtinSkill('web-research');
    if (def === undefined) throw new Error('missing built-in web-research');
    await as(userA, (c) => saveOverride(c, userA, def, OVERRIDE));
    await as(userA, (c) => deleteSkill(c, userA, 'web-research'));
    await as(userA, (c) => saveOverride(c, userA, def, OVERRIDE));
    await as(userA, (c) => resetBuiltins(c, userA));
    expect(await history(userA, 'web-research')).toEqual([
      [4, 'reset', def.instructions],
      [3, 'user', OVERRIDE.instructions],
      [2, 'reset', def.instructions],
      [1, 'user', OVERRIDE.instructions],
    ]);
  });

  it('reset leaves a kept built-in override and appends it no version', async () => {
    const [kept, dropped] = ['dev-workflow', 'web-research'].map((key) => builtinSkill(key));
    if (kept === undefined || dropped === undefined) throw new Error('missing built-in');
    await as(userB, (c) => saveOverride(c, userB, kept, OVERRIDE));
    await as(userB, (c) => saveOverride(c, userB, dropped, OVERRIDE));
    await as(userB, (c) => resetBuiltins(c, userB, [kept.key]));
    // user_skills forces RLS: read it as userB, not through the admin pool (no app.user_id).
    const left = await as(userB, (c) =>
      c.query('SELECT key FROM runtime.user_skills WHERE user_id = $1', [userB]),
    );
    expect(left.rows).toEqual([{ key: kept.key }]);
    expect(await history(userB, kept.key)).toEqual([[1, 'user', OVERRIDE.instructions]]);
    expect(await history(userB, dropped.key)).toHaveLength(2);
  });

  it('keeps history readable after delete, and hides it from another user', async () => {
    expect(await as(userA, (c) => deleteSkill(c, userA, 'versioned'))).toBe(true);
    expect(await history(userA, 'versioned')).toHaveLength(3);
    expect(await history(userB, 'versioned')).toEqual([]);
    expect(await as(userB, (c) => getVersion(c, 'versioned', 1))).toBeUndefined();
  });
});
