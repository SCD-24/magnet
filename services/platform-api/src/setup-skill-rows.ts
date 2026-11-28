import type { Client } from '@connectrpc/connect';
import type { AgentToolGrant } from '@magnet/api-contract';
import { BUILTIN_SETUPS, GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import type { BuiltinSetup, SetupAddition } from '@magnet/api-contract/setups';
import {
  clearSetupSkills,
  replaceSetupSkills,
  skillSettingRows,
  withUserContext,
} from '@magnet/db';
import type { AgentAdmin, Agents, ToolAdmin } from '@magnet/guard-proto';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { z } from 'zod';
import { specTools } from './agent-tools.js';
import { resolveSetup } from './setups-store.js';
import { hiddenSkillKeys, visibleSkillKeys } from './skill-defaults.js';

/** Dependencies of the setup routes. */
export interface SetupDeps {
  pool: pg.Pool;
  /** Registry Agents client, used to confirm the caller owns the agent. */
  agents: Client<typeof Agents>;
  /** Registry AgentAdmin client; absent without REGISTRY_MTLS_URL (routes answer 503). */
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  /** Tool registry client; absent when TOOL_REGISTRY_URL is unset (applying a setup answers 503). */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  /**
   * NATIVE_DEVELOPMENT; while off, setups listed 'flag' and the gated skill keys are hidden, and
   * the skill rows of those keys are left as they are.
   */
  nativeDevelopment?: boolean | undefined;
  /** The built-in setups; defaults to BUILTIN_SETUPS (tests inject their own). */
  builtinSetups?: readonly BuiltinSetup[] | undefined;
  /** Receives the warning when a setup's skill rows cannot be written. */
  logger?: Logger | undefined;
}

/** The setup recorded in a definition spec (`spec.setup`). */
export interface SpecSetup {
  key: string;
  sub_agents: boolean;
  added: SetupAddition[];
}

/** The tools and setup of an agent's active definition. */
export interface ActiveSetup {
  /** The active definition version. */
  version: number;
  tools: AgentToolGrant[];
  /** Undefined when the spec records no setup (General). */
  setup: SpecSetup | undefined;
}

const addition = z.object({ tool_id: z.string(), actions: z.array(z.string()).default([]) });
const specSetup = specTools.extend({
  setup: z
    .object({ key: z.string(), sub_agents: z.boolean(), added: z.array(addition).default([]) })
    .optional(),
});

const LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('agent-setup:' || $1, 0))";

/**
 * Read the tools and setup of an agent's active definition from the registry.
 * @param agentAdmin - registry AgentAdmin client.
 * @param userId - authenticated caller.
 * @param agentId - the agent's ULID.
 * @throws ConnectError as the registry answers (NotFound for an unknown or another user's agent).
 */
export async function readActiveSetup(
  agentAdmin: Client<typeof AgentAdmin>,
  userId: string,
  agentId: string,
): Promise<ActiveSetup> {
  const def = await agentAdmin.getDefinition({ userId, agentId, version: 0 });
  const spec = specSetup.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
  return { version: def.version, tools: spec.tools, setup: spec.setup };
}

/**
 * Make an agent's setup skill rows follow its active definition. In one user transaction: take
 * the agent's setup lock, read the active definition's `spec.setup.key` from the registry, and
 * replace the agent's 'setup' rows with that setup's skills that are not hidden (no setup,
 * General, an unknown key or only hidden skills: the 'setup' rows are removed). Rows the user
 * wrote and rows of hidden skill keys are never changed.
 * @param deps - pool, registry AgentAdmin client and the NATIVE_DEVELOPMENT flag.
 * @param userId - authenticated caller.
 * @param agentId - the agent's ULID.
 * @param builtins - the built-in setups to resolve the key against.
 * @throws when the registry read or a row write fails; the transaction is then rolled back.
 */
export function writeSetupSkillRows(
  deps: Pick<SetupDeps, 'pool' | 'nativeDevelopment'> & { agentAdmin: Client<typeof AgentAdmin> },
  userId: string,
  agentId: string,
  builtins: readonly BuiltinSetup[] = BUILTIN_SETUPS,
): Promise<void> {
  return withUserContext(deps.pool, userId, async (client) => {
    await client.query(LOCK_SQL, [agentId]);
    const key = (await readActiveSetup(deps.agentAdmin, userId, agentId)).setup?.key;
    const general = key === undefined || key === GENERAL_SETUP_KEY;
    const listed = general ? [] : ((await resolveSetup(client, key, builtins))?.skills ?? []);
    const skills = visibleSkillKeys(deps, listed);
    const hidden = hiddenSkillKeys(deps);
    if (skills.length === 0) return clearSetupSkills(client, userId, agentId, hidden);
    await replaceSetupSkills(client, userId, agentId, skills, hidden);
  });
}

/**
 * The skills of a setup that the agent has no row for in runtime.skill_setting (whoever wrote
 * it): the skill-row write of a create or apply that did not land.
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param skills - the setup's skill keys.
 * @returns the keys without an agent row, in the setup's order.
 */
export async function pendingSetupSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  skills: readonly string[],
): Promise<string[]> {
  if (skills.length === 0) return [];
  const rows = await skillSettingRows(client, userId, agentId);
  const held = new Set(rows.filter((r) => r.agentId !== null).map((r) => r.key));
  return skills.filter((k) => !held.has(k));
}

/**
 * The agent's skill rows a setup wrote (source 'setup') that the active setup does not list: rows
 * a setup that is no longer the agent's left behind. Removing the setup clears them, except rows
 * of hidden skill keys, which this list still includes (the caller filters them).
 * @param client - a client running under the user's RLS context.
 * @param userId - tenant ULID.
 * @param agentId - the agent's ULID.
 * @param skills - the active setup's skill keys ([] when no setup is recorded).
 * @returns the stale keys in row order; [] when there are none.
 */
export async function staleSetupSkills(
  client: pg.PoolClient,
  userId: string,
  agentId: string,
  skills: readonly string[],
): Promise<string[]> {
  const rows = await skillSettingRows(client, userId, agentId);
  return rows
    .filter((r) => r.agentId !== null && r.source === 'setup' && !skills.includes(r.key))
    .map((r) => r.key);
}
