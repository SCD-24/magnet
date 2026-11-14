/**
 * Model-routing compare-and-set over real Postgres as the `platform_api_model_routing` role:
 * the first save (expected 0) writes version 1, a stale version is refused, and another user's
 * row is neither read nor changed.
 *
 * Needs a migrated Postgres (`DATABASE_URL`); skipped cleanly without it.
 */
import { createPool, migrate } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_ROUTING, readRouting, writeRouting } from './model-routing-store.js';

const databaseUrl = process.env.DATABASE_URL;
const ROLE = 'platform_api_model_routing';
const FIRST = 1;
const SECOND = 2;
const STALE = 7;

const fast = { provider: 'anthropic', model: 'haiku' };
const deep = { provider: 'anthropic', model: 'opus' };
const decider = { source: 'openrouter' as const, provider: 'openrouter', model: 'some/decider' };
const first = { tiers: { fast }, decider, allow_stronger: true };
const second = { tiers: { fast, deep }, decider: null, allow_stronger: false };

describe.skipIf(databaseUrl === undefined)('model routing store (requires DATABASE_URL)', () => {
  const user = ulid();
  const other = ulid();
  let pool: pg.Pool;

  beforeAll(async () => {
    await migrate(databaseUrl ?? '');
    pool = createPool(databaseUrl ?? '');
    pool.on('connect', (c) => void c.query(`SET ROLE ${ROLE}`));
  });

  afterAll(async () => {
    await pool.end();
  });

  it('reads the defaults when the user has no row', async () => {
    expect(await readRouting(pool, user)).toEqual(DEFAULT_ROUTING);
  });

  it('writes version 1 on the first save and reads it back', async () => {
    expect(await writeRouting(pool, user, first, 0)).toBe(FIRST);
    expect(await readRouting(pool, user)).toEqual({ ...first, version: FIRST });
  });

  it('refuses a repeated first save and a stale version, leaving the row unchanged', async () => {
    expect(await writeRouting(pool, user, second, 0)).toBeNull();
    expect(await writeRouting(pool, user, second, STALE)).toBeNull();
    expect(await readRouting(pool, user)).toEqual({ ...first, version: FIRST });
  });

  it('updates and bumps the version when expected matches', async () => {
    expect(await writeRouting(pool, user, second, FIRST)).toBe(SECOND);
    expect(await readRouting(pool, user)).toEqual({ ...second, version: SECOND });
  });

  it('keeps another user row separate under row-level security', async () => {
    expect(await readRouting(pool, other)).toEqual(DEFAULT_ROUTING);
    expect(await writeRouting(pool, other, first, SECOND)).toBeNull();
    expect(await writeRouting(pool, other, first, 0)).toBe(FIRST);
    expect(await readRouting(pool, user)).toEqual({ ...second, version: SECOND });
  });
});
