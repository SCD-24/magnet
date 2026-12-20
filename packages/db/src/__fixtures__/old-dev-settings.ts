import { readFileSync } from 'node:fs';
import pg from 'pg';
import { expect } from 'vitest';
import { dbUrl, inTx, lockMigrationDdl, reapplyMigrationSql } from './db.js';

export const STORE_MIGRATION_SQL = readFileSync(
  new URL('../../../../db/migrations/0207_dev_setting_store.sql', import.meta.url),
  'utf8',
);

const OLD_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS runtime.repo_setting (
  user_id public.ulid NOT NULL,
  repo_key text NOT NULL,
  no_checks boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, repo_key),
  CONSTRAINT repo_setting_repo_key_len CHECK (char_length(repo_key) BETWEEN 1 AND 600)
);

ALTER TABLE runtime.repo_setting OWNER TO runtime_owner;
ALTER TABLE runtime.repo_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.repo_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.repo_setting;
CREATE POLICY tenant_isolation ON runtime.repo_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.repo_setting TO runtime_service;
GRANT SELECT ON runtime.repo_setting TO platform_api_plans;

CREATE TABLE IF NOT EXISTS runtime.dev_agent_setting (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  require_gate boolean NOT NULL DEFAULT false,
  force_with_lease boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id)
);

ALTER TABLE runtime.dev_agent_setting OWNER TO runtime_owner;
ALTER TABLE runtime.dev_agent_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_agent_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.dev_agent_setting;
CREATE POLICY tenant_isolation ON runtime.dev_agent_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.dev_agent_setting TO runtime_service;
GRANT SELECT ON runtime.dev_agent_setting TO platform_api_plans;

CREATE TABLE IF NOT EXISTS runtime.dev_user_setting (
  user_id public.ulid PRIMARY KEY,
  follow_up boolean NOT NULL DEFAULT true,
  follow_up_days integer NOT NULL DEFAULT 7 CHECK (follow_up_days BETWEEN 1 AND 30),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.dev_user_setting OWNER TO runtime_owner;
ALTER TABLE runtime.dev_user_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.dev_user_setting FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.dev_user_setting;
CREATE POLICY tenant_isolation ON runtime.dev_user_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.dev_user_setting TO platform_api_plans;
`;

export async function restoreOldDevSettings(c: pg.Client): Promise<void> {
  await lockMigrationDdl(c);
  await c.query(OLD_TABLES_SQL);
  await reapplyMigrationSql(c, STORE_MIGRATION_SQL);
}

async function oldTablesVisible(): Promise<number> {
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();
  try {
    const sql = `SELECT count(*)::int AS n FROM unnest(ARRAY['runtime.repo_setting',
      'runtime.dev_agent_setting', 'runtime.dev_user_setting']) t WHERE to_regclass(t) IS NOT NULL`;
    return (await c.query<{ n: number }>(sql)).rows[0]!.n;
  } finally {
    await c.end();
  }
}

export async function oldDevSettingsTx(fn: (c: pg.Client) => Promise<void>): Promise<void> {
  await inTx(async (c) => {
    await restoreOldDevSettings(c);
    await fn(c);
  });
  expect(await oldTablesVisible()).toBe(0);
}
