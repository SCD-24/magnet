import { DEVELOPER_SETUP_KEY } from '@magnet/api-contract/setups';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { lockDevSettings } from './development-store.js';

export interface DevGateDefaultDeps {
  pool?: pg.Pool | undefined;
  nativeDevelopment?: boolean | undefined;
  logger?: Logger | undefined;
}

const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
const DEFAULT_SQL = `SELECT runtime.dev_agent_setting_set($1, true, NULL)
  WHERE coalesce(runtime.dev_settings_for($1, NULL) -> 'require_gate' ->> 'source', 'default')
    <> 'agent'`;

export async function defaultDevGate(
  deps: DevGateDefaultDeps,
  userId: string,
  agentId: string,
  setupKey: string | undefined,
): Promise<void> {
  const { pool } = deps;
  if (deps.nativeDevelopment !== true || setupKey !== DEVELOPER_SETUP_KEY) return;
  try {
    if (pool === undefined) throw new Error('no pool');
    await withUserContext(pool, userId, async (c) => {
      await lockDevSettings(c, 'user', '');
      await lockDevSettings(c, 'agent', agentId);
      await c.query(ROLE_SQL);
      await c.query(DEFAULT_SQL, [agentId]);
    });
  } catch (err) {
    deps.logger?.warn({ agentId, err: String(err) }, 'developer gate default not set');
  }
}
