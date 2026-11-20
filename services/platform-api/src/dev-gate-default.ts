/**
 * The default gate switch of a Developer agent: when the Developer setup is applied and the agent
 * has no dev setting row yet, the requirement for the ship gate is switched on once. An existing
 * row is never changed and removing the setup changes nothing. A failure is logged and never
 * fails the apply. Nothing runs while NATIVE_DEVELOPMENT is off.
 */
import { DEVELOPER_SETUP_KEY } from '@magnet/api-contract/setups';
import { withUserContext } from '@magnet/db';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';

/** Dependencies of {@link defaultDevGate}. */
export interface DevGateDefaultDeps {
  pool?: pg.Pool | undefined;
  nativeDevelopment?: boolean | undefined;
  logger?: Logger | undefined;
}

const ROLE_SQL = 'SET LOCAL ROLE platform_api_plans';
/** $1 agent: sets the requirement only while the agent has no row. */
const DEFAULT_SQL = `SELECT runtime.dev_agent_setting_set($1, true, NULL)
  WHERE NOT EXISTS (SELECT 1 FROM runtime.dev_agent_setting s WHERE s.agent_id = $1)`;

/**
 * Switch the gate requirement on for an agent that was just given the Developer setup.
 * @param deps - pool, the NATIVE_DEVELOPMENT flag and the logger.
 * @param userId - the agent's owner.
 * @param agentId - the agent.
 * @param setupKey - the key of the setup that was applied; undefined when none is.
 */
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
      await c.query(ROLE_SQL);
      await c.query(DEFAULT_SQL, [agentId]);
    });
  } catch (err) {
    deps.logger?.warn({ agentId, err: String(err) }, 'developer gate default not set');
  }
}
