/**
 * runtime.user_agent_templates over real Postgres RLS (pool = a test role inheriting
 * platform_api_agent_templates, like the deployed service role): one user's definitions are never
 * visible to another user, a row forged for another user is refused, and reset keeps custom rows.
 *
 * Needs a migrated Postgres (`DATABASE_URL`, a non-superuser login so RLS applies); skipped
 * cleanly without it.
 */
import {
  BUILTIN_AGENT_TEMPLATES,
  builtinAgentTemplate,
} from '@magnet/api-contract/agent-templates';
import { createPool, migrate, withUserContext } from '@magnet/db';
import type pg from 'pg';
import { ulid } from 'ulid';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCustom,
  deleteRow,
  readTemplates,
  resetBuiltins,
  saveOverride,
  updateCustom,
  userTemplate,
} from './agent-templates-store.js';

const databaseUrl = process.env.DATABASE_URL;
const TEST_ROLE = 'platform_api_agent_templates_test';
const CREATE_ROLE_SQL = `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_ROLE}') THEN
    CREATE ROLE ${TEST_ROLE} NOLOGIN IN ROLE platform_api_agent_templates;
    -- Keep SET but not INHERIT, so the login does not inherit the role's privileges.
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      GRANT ${TEST_ROLE} TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
    END IF;
  END IF;
END $$`;
const FORGE_SQL = `INSERT INTO runtime.user_agent_templates
  (user_id, key, builtin, title, description, instructions) VALUES ($1, 'qa', true, 'x', '', 'x')`;
const TEXTS = { title: 'Mine', description: '', instructions: 'Only mine.' };
/** A saved setup key as setups-store makes it: `custom-` and a lowercase ULID. */
const SAVED = `custom-${ulid().toLowerCase()}`;

describe.skipIf(databaseUrl === undefined)('agent templates RLS (requires DATABASE_URL)', () => {
  const userA = ulid();
  const userB = ulid();
  const userC = ulid();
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
    await admin.query('DELETE FROM runtime.user_agent_templates WHERE user_id = ANY($1)', [
      [userA, userB, userC],
    ]);
    await api.end();
    await admin.end();
  });

  it('keeps one user definitions from the other and refuses a forged row', async () => {
    const dev = builtinAgentTemplate('dev');
    if (dev === undefined) throw new Error('missing built-in dev');
    await withUserContext(api, userA, (c) => saveOverride(c, dev, TEXTS));
    const made = await withUserContext(api, userA, (c) => createCustom(c, userA, TEXTS));
    expect((await userTemplate(api, userA, 'dev'))?.customized).toBe(true);
    expect((await userTemplate(api, userB, 'dev'))?.customized).toBe(false);
    expect(await userTemplate(api, userB, made?.key ?? '')).toBeUndefined();
    await expect(
      withUserContext(api, userB, (c) => c.query(FORGE_SQL, [userA])),
    ).rejects.toMatchObject({ code: '42501' });
    await withUserContext(api, userA, resetBuiltins);
    const after = await withUserContext(api, userA, readTemplates);
    expect(after.filter((t) => t.customized)).toEqual([]);
    expect(after.at(-1)).toEqual(made);
  });

  it('stores setupKey, returns it, and clears it when a built-in is reset', async () => {
    const dev = builtinAgentTemplate('dev');
    if (dev === undefined) throw new Error('missing built-in dev');
    const asC = <T>(fn: (c: pg.PoolClient) => Promise<T>) => withUserContext(api, userC, fn);
    await asC((c) => saveOverride(c, dev, { ...TEXTS, setupKey: SAVED }));
    expect((await userTemplate(api, userC, 'dev'))?.setupKey).toBe(SAVED);
    const made = await asC((c) => createCustom(c, userC, TEXTS));
    expect((await userTemplate(api, userC, made?.key ?? ''))?.setupKey).toBe('general');
    await asC((c) => updateCustom(c, made?.key ?? '', { ...TEXTS, setupKey: SAVED }));
    expect((await userTemplate(api, userC, made?.key ?? ''))?.setupKey).toBe(SAVED);
    await asC((c) => deleteRow(c, 'dev'));
    expect((await userTemplate(api, userC, 'dev'))?.setupKey).toBe(dev.setupKey);
    await asC((c) => saveOverride(c, dev, { ...TEXTS, setupKey: SAVED }));
    await asC(resetBuiltins);
    expect((await asC(readTemplates)).map((t) => t.setupKey)).toEqual([
      ...BUILTIN_AGENT_TEMPLATES.map((t) => t.setupKey),
      SAVED,
    ]);
  });
});
