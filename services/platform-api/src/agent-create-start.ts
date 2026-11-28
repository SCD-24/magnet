/**
 * What a new agent starts from: the tool grants, the description and instructions texts and the
 * setup the create request selects, resolved from the caller's stored preferences or the built-in
 * defaults.
 */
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
/** The skill-row write after a create is tried once and retried once. */
const SKILL_ROW_ATTEMPTS = 2;

type Parsed = CreateAgentRequest;

/**
 * The texts a new agent starts from: a template's description and instructions, and the key of
 * the setup it starts with (none means General).
 */
export interface StartingTexts {
  description: string;
  instructions: string;
  setupKey?: string | undefined;
}

/** What the start of a new agent reads: the pool, the flag and the tool registry. */
export interface StartDeps {
  pool?: pg.Pool | undefined;
  /** NATIVE_DEVELOPMENT; while off, built-in setups listed 'flag' resolve to General. */
  nativeDevelopment?: boolean | undefined;
  /** Validates the grants a setup adds; a non-General setup answers 503 without it. */
  toolAdmin?: Client<typeof ToolAdmin> | undefined;
}

/** Everything a new agent starts from. */
export interface StartingPoint {
  texts: StartingTexts;
  /** The allowlist; undefined means DEFAULT_AGENT_TOOLS. */
  tools: AgentToolGrant[] | undefined;
  /** The setup recorded in the spec; undefined for General. */
  setup?: SpecSetup;
}

/** The blank start of role `custom`: no description, the registry's default instructions. */
const BLANK_START: StartingTexts = { description: '', instructions: DEFAULT_INSTRUCTIONS };

/**
 * The template key a request selects: `template`, else its role (a built-in key); undefined for
 * role `custom`, the blank start.
 * @param req - parsed request.
 */
function selectedTemplateKey(req: Parsed): string | undefined {
  if (req.template !== undefined) return req.template;
  return req.role === 'custom' ? undefined : req.role;
}

/**
 * The built-in texts of the request's selection (no user overrides); blank for anything else.
 * @param req - parsed request.
 */
export function builtinTexts(req: Parsed): StartingTexts {
  const key = selectedTemplateKey(req);
  return (key === undefined ? undefined : builtinAgentTemplate(key)) ?? BLANK_START;
}

/**
 * The caller's new-agent tool grants: undefined (DEFAULT_AGENT_TOOLS) without a pool. Answers a
 * failed preferences read like the module's other upstream failures (502, or 503 with
 * Retry-After) and returns null.
 * @param deps - carries the pool the preferences are read from.
 * @param userId - the caller.
 * @param res - response.
 */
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

/** The caller's effective texts for a selected template key, read from the pool. */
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

/**
 * The texts the new agent starts from: the caller's effective template (their override of a
 * built-in, the built-in default, or one of their custom templates), or the blank start for role
 * `custom`. Without a pool only built-in defaults resolve. Answers 404 `unknown_template` for a
 * key the caller does not have, or the upstream error when the templates cannot be read, and
 * returns null.
 * @param deps - carries the pool the templates are read from.
 * @param userId - the caller.
 * @param req - parsed request.
 * @param res - response.
 */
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

/** The built-in setups a create may resolve to: one listed 'flag' only while the flag is on. */
function listedBuiltins(nativeDevelopment: boolean | undefined) {
  return BUILTIN_SETUPS.filter((s) => s.listed === 'always' || nativeDevelopment === true);
}

/**
 * The setup a template's key resolves to: a listed built-in or the caller's saved setup. General,
 * and any other key (or any key without a pool), is undefined. Answers a failed read like the
 * module's other upstream failures and returns null.
 */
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

/** The caller's defaults with the setup's grants added, and the spec.setup that records it. */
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

/**
 * Validate the grants a setup added (each final grant of a tool in `added`) against the tool
 * registry, with the codes of PUT /v1/agents/:id/tools. Answers 503 `tool_registry_unavailable`
 * without a tool registry client, or the 422 problem, and returns false.
 */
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

/**
 * What the new agent starts from: the caller's tool defaults, the selected template's texts and
 * its setup (the template's setup key; role `custom` is General). A setup other than General adds
 * its grants over the defaults, after they pass the tool registry. Answers the failure and
 * returns null.
 * @param deps - pool, flag and tool registry client.
 * @param userId - the caller.
 * @param req - parsed request.
 * @param res - response.
 */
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

/**
 * Write a new agent's setup skill rows, retrying once. A second failure is logged as a warning;
 * GET /v1/agents/:id/setup then reports the skills as pending.
 * @param deps - pool, registry AgentAdmin client, NATIVE_DEVELOPMENT flag and logger.
 * @param userId - the caller.
 * @param agentId - the new agent.
 * @returns whether the rows were written.
 */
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
