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

export interface SetupDeps {
  pool: pg.Pool;
  agents: Client<typeof Agents>;
  agentAdmin?: Client<typeof AgentAdmin> | undefined;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
  nativeDevelopment?: boolean | undefined;
  builtinSetups?: readonly BuiltinSetup[] | undefined;
  logger?: Logger | undefined;
}

export interface SpecSetup {
  key: string;
  sub_agents: boolean;
  added: SetupAddition[];
}

export interface ActiveSetup {
  version: number;
  tools: AgentToolGrant[];
  setup: SpecSetup | undefined;
}

const addition = z.object({ tool_id: z.string(), actions: z.array(z.string()).default([]) });
const specSetup = specTools.extend({
  setup: z
    .object({ key: z.string(), sub_agents: z.boolean(), added: z.array(addition).default([]) })
    .optional(),
});

const LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('agent-setup:' || $1, 0))";

export async function readActiveSetup(
  agentAdmin: Client<typeof AgentAdmin>,
  userId: string,
  agentId: string,
): Promise<ActiveSetup> {
  const def = await agentAdmin.getDefinition({ userId, agentId, version: 0 });
  const spec = specSetup.parse(JSON.parse(new TextDecoder().decode(def.specJson)));
  return { version: def.version, tools: spec.tools, setup: spec.setup };
}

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
