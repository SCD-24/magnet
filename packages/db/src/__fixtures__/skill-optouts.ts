import { readFileSync } from 'node:fs';
import type pg from 'pg';
import { lockMigrationDdl, reapplyMigrationSql } from './db.js';

/** The SQL of migration 0175, which created the mirror function and its two triggers. */
export const SETTING_MIGRATION_SQL = readFileSync(
  new URL('../../../../db/migrations/0175_skill_setting_and_builtin_keys.sql', import.meta.url),
  'utf8',
);

/** What migration 0081 did for runtime.agent_skill_optouts: table, owner, RLS, policy, grants. */
const OPTOUTS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS runtime.agent_skill_optouts (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  skill_key text NOT NULL CHECK (skill_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  PRIMARY KEY (user_id, agent_id, skill_key)
);

ALTER TABLE runtime.agent_skill_optouts OWNER TO runtime_owner;
ALTER TABLE runtime.agent_skill_optouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_skill_optouts FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_skill_optouts;
CREATE POLICY tenant_isolation ON runtime.agent_skill_optouts
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.agent_skill_optouts TO platform_api_skills;
GRANT SELECT ON runtime.agent_skill_optouts TO runtime_service, agent_worker_skills;
`;

/**
 * Rebuilds, inside the transaction `c`, the state before migration 0185: the table
 * runtime.agent_skill_optouts as 0081 made it, then the mirror function and the two triggers of
 * 0175. It takes the migration lock first, so call it before the transaction touches any table.
 */
export async function restoreSkillOptouts(c: pg.Client): Promise<void> {
  await lockMigrationDdl(c);
  await c.query(OPTOUTS_TABLE_SQL);
  await reapplyMigrationSql(c, SETTING_MIGRATION_SQL);
}
