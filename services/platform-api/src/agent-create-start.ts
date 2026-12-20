import type { ServerResponse } from 'node:http';
import type { Client } from '@connectrpc/connect';
import { DEFAULT_AGENT_TOOLS } from '@magnet/api-contract';
import type { AgentToolGrant, CreateAgentRequest } from '@magnet/api-contract';
import { DEFAULT_INSTRUCTIONS } from '@magnet/api-contract/agent-defaults';
import { builtinAgentTemplate } from '@magnet/api-contract/agent-templates';
import { BUILTIN_SETUPS, CustomSetupKey, GENERAL_SETUP_KEY } from '@magnet/api-contract/setups';
import { withUserContext } from '@magnet/db';
import type { AgentAdmin, ToolAdmin } from '@magnet/guard-proto';
import { sendError } from '@magnet/service-kit';
import type { Logger } from '@magnet/service-kit';
import type pg from 'pg';
import { grantsValid } from './agent-tools.js';
import { userTemplate } from './agent-templates-store.js';
import { flaggedToolsAllowed } from './flagged-tools.js';
import { addSetup } from './setup-apply.js';
import { writeSetupSkillRows } from './setup-skill-rows.js';
import type { SpecSetup } from './setup-skill-rows.js';
import { resolveSetup } from './setups-store.js';
import type { ResolvedSetup } from './setups-store.js';
import { userToolGrants } from './tool-defaults.js';
import { sendUpstreamError } from './upstream-errors.js';

const HTTP_NOT_FOUND = 404;
const HTTP_UNAVAILABLE = 503;
const SKILL_ROW_ATTEMPTS = 2;

type Parsed = CreateAgentRequest;

export interface StartingTexts {
  description: string;
  instructions: string;
  setupKey?: string | undefined;
}

export interface StartDeps {
  pool?: pg.Pool | undefined;
  nativeDevelopment?: boolean | undefined;
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
}

export interface StartingPoint {
  texts: StartingTexts;
  tools: AgentToolGrant[] | undefined;
  setup?: SpecSetup;
}

const BLANK_START: StartingTexts = { description: '', instructions: DEFAULT_INSTRUCTIONS };

function selectedTemplateKey(req: Parsed): string | undefined {
  if (req.template !== undefined) return req.template;
  return req.role === 'custom' ? undefined : req.role;
}

export function builtinTexts(req: Parsed): StartingTexts {
  const key = selectedTemplateKey(req);
  return (key === undefined ? undefined : builtinAgentTemplate(key)) ?? BLANK_START;
}

export async function startingTools(
  deps: { pool?: pg.Pool | undefined },
  userId: string,
  res: ServerResponse,
): Promise<AgentToolGrant[] | undefined | null> {
  if (deps.pool === undefined) return undefined;
  try {
    return await userToolGrants(deps.pool, userId);
  } catch (err) {
    sendUpstreamError(res, err, 'tool_defaults_unavailable');
    return null;
  }
}

function unknownTemplate(res: ServerResponse): null {
  sendError(res, HTTP_NOT_FOUND, 'unknown_template', 'unknown agent template');
  return null;
}

async function storedTexts(
  pool: pg.Pool,
  userId: string,
  key: string,
  res: ServerResponse,
): Promise<StartingTexts | null> {
  try {
    return (await userTemplate(pool, userId, key)) ?? unknownTemplate(res);
  } catch (err) {
    sendUpstreamError(res, err, 'agent_templates_unavailable');
    return null;
  }
}

export async function startingTexts(
  deps: { pool?: pg.Pool | undefined },
  userId: string,
  req: Parsed,
  res: ServerResponse,
): Promise<StartingTexts | null> {
  const key = selectedTemplateKey(req);
  if (key === undefined) return BLANK_START;
  if (deps.pool !== undefined) return storedTexts(deps.pool, userId, key, res);
  return builtinAgentTemplate(key) ?? unknownTemplate(res);
}

function listedBuiltins(nativeDevelopment: boolean | undefined) {
  return BUILTIN_SETUPS.filter((s) => s.listed === 'always' || nativeDevelopment === true);
}

async function startingSetup(
  deps: StartDeps,
  userId: string,
  key: string,
  res: ServerResponse,
): Promise<ResolvedSetup | undefined | null> {
  const listed = listedBuiltins(deps.nativeDevelopment);
  const known = listed.some((s) => s.key === key) || CustomSetupKey.safeParse(key).success;
  if (key === GENERAL_SETUP_KEY || !known || deps.pool === undefined) return undefined;
  try {
    return await withUserContext(deps.pool, userId, (c) => resolveSetup(c, key, listed));
  } catch (err) {
    sendUpstreamError(res, err, 'setups_unavailable');
    return null;
  }
}

function withSetup(
  defaults: readonly AgentToolGrant[],
  setup: ResolvedSetup,
): { tools: AgentToolGrant[]; setup: SpecSetup } {
  const { tools, added } = addSetup(
    defaults,
    setup.tools === 'user-defaults' ? defaults : setup.tools,
  );
  return { tools, setup: { key: setup.key, sub_agents: setup.subAgents, added } };
}

async function setupGrantsValid(
  deps: StartDeps,
  userId: string,
  start: { tools: AgentToolGrant[]; setup: SpecSetup },
  res: ServerResponse,
): Promise<boolean> {
  if (deps.toolAdmin === undefined) {
    const code = 'tool_registry_unavailable';
    sendError(res, HTTP_UNAVAILABLE, code, code.replace(/_/g, ' '));
    return false;
  }
  const ids = new Set(start.setup.added.map((a) => a.tool_id));
  const grants = start.tools.filter((t) => ids.has(t.tool_id));
  return grantsValid(deps.toolAdmin, userId, grants, res);
}

export async function startingPoint(
  deps: StartDeps,
  userId: string,
  req: Parsed,
  res: ServerResponse,
): Promise<StartingPoint | null> {
  const tools = await startingTools(deps, userId, res);
  if (tools === null) return null;
  const texts = await startingTexts(deps, userId, req, res);
  if (texts === null) return null;
  const setup = await startingSetup(deps, userId, texts.setupKey ?? GENERAL_SETUP_KEY, res);
  if (setup === null) return null;
  if (setup === undefined) return { texts, tools };
  const applied = withSetup(tools ?? DEFAULT_AGENT_TOOLS, setup);
  if (!flaggedToolsAllowed(deps, [], applied.tools, res)) return null;
  if (!(await setupGrantsValid(deps, userId, applied, res))) return null;
  return { texts, ...applied };
}

export async function setupSkillsWritten(
  deps: {
    pool?: pg.Pool | undefined;
    agentAdmin: Client<typeof AgentAdmin>;
    nativeDevelopment?: boolean | undefined;
    logger?: Logger | undefined;
  },
  userId: string,
  agentId: string,
): Promise<boolean> {
  const { pool, agentAdmin, nativeDevelopment } = deps;
  let failure: unknown = 'no pool';
  for (let attempt = 0; pool !== undefined && attempt < SKILL_ROW_ATTEMPTS; attempt++) {
    try {
      await writeSetupSkillRows({ pool, agentAdmin, nativeDevelopment }, userId, agentId);
      return true;
    } catch (err) {
      failure = err;
    }
  }
  deps.logger?.warn({ agentId, err: String(failure) }, 'setup skill rows not written');
  return false;
}
