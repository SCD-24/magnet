import type { IncomingMessage, ServerResponse } from 'node:http';
import { Code, ConnectError } from '@connectrpc/connect';
import type { Client } from '@connectrpc/connect';
import { AGENT_TOOLS_MAX_VERSION } from '@magnet/api-contract';
import type { AgentToolGrant } from '@magnet/api-contract';
import {
  BUILTIN_SETUPS,
  GENERAL_SETUP_KEY,
  PutAgentSetup,
  SETUP_KEY_PATTERN,
} from '@magnet/api-contract/setups';
import type {
  AgentSetupState,
  BuiltinSetup,
  SetupAddition,
  SetupPreview,
} from '@magnet/api-contract/setups';
import { skillSettingRows, withUserContext } from '@magnet/db';
import type { AgentAdmin, ToolAdmin } from '@magnet/guard-proto';
import { readJsonOr413, sendError, sendJson } from '@magnet/service-kit';
import { failRegistry } from './agent-model.js';
import { actionsWithinLimit, grantsValid } from './agent-tools.js';
import { defaultDevGate } from './dev-gate-default.js';
import { flaggedToolsAllowed } from './flagged-tools.js';
import { switchSetup } from './setup-apply.js';
import type { SetupSwitch } from './setup-apply.js';
import {
  pendingSetupSkills,
  readActiveSetup,
  staleSetupSkills,
  writeSetupSkillRows,
} from './setup-skill-rows.js';
import type { ActiveSetup, SetupDeps } from './setup-skill-rows.js';
import { resolveSetup } from './setups-store.js';
import type { ResolvedSetup } from './setups-store.js';
import { visibleSkillKeys, visibleSkills } from './skill-defaults.js';
import { sendUpstreamError } from './upstream-errors.js';
import { parseBody } from './validation.js';

export const AGENT_SETUP_PATH = /^\/v1\/agents\/([^/]+)\/setup$/;
export const AGENT_SETUP_PREVIEW_PATH = /^\/v1\/agents\/([^/]+)\/setup\/preview$/;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_GATEWAY = 502;
const HTTP_UNAVAILABLE = 503;
const MAX_BODY_BYTES = 1024;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const VERSION = /^[1-9]\d{0,9}$/;
const URL_BASE = 'http://x';
const GENERAL_TITLE = 'General';

interface Ctx {
  deps: SetupDeps;
  agentAdmin: Client<typeof AgentAdmin>;
  userId: string;
  agentId: string;
  req: IncomingMessage;
  res: ServerResponse;
}

export function isAgentSetupRoute(method: string | undefined, path: string): boolean {
  if (AGENT_SETUP_PREVIEW_PATH.test(path)) return method === 'GET';
  return (
    AGENT_SETUP_PATH.test(path) && (method === 'GET' || method === 'PUT' || method === 'DELETE')
  );
}

export function allSetups(deps: SetupDeps): readonly BuiltinSetup[] {
  return deps.builtinSetups ?? BUILTIN_SETUPS;
}

export function listedSetups(deps: SetupDeps): BuiltinSetup[] {
  return allSetups(deps).filter((s) => s.listed === 'always' || deps.nativeDevelopment === true);
}

export function unavailable(res: ServerResponse, code: string): void {
  sendError(res, HTTP_UNAVAILABLE, code, code.replace(/_/g, ' '));
}

export function unknownSetup(res: ServerResponse): void {
  sendError(res, HTTP_NOT_FOUND, 'unknown_setup', 'unknown setup');
}

function failRead(res: ServerResponse, err: unknown): undefined {
  if (err instanceof ConnectError && err.code === Code.NotFound) {
    sendError(res, HTTP_NOT_FOUND, 'not_found', 'agent not found');
  } else {
    sendUpstreamError(res, err, 'registry_unavailable');
  }
  return undefined;
}

export async function ownedAgent(
  deps: Pick<SetupDeps, 'agents'>,
  userId: string,
  agentId: string,
  res: ServerResponse,
): Promise<Awaited<ReturnType<SetupDeps['agents']['getAgent']>> | undefined> {
  try {
    return await deps.agents.getAgent({ userId, agentId });
  } catch (err) {
    return failRead(res, err);
  }
}

async function ownedActive(c: Ctx): Promise<ActiveSetup | undefined> {
  if ((await ownedAgent(c.deps, c.userId, c.agentId, c.res)) === undefined) return undefined;
  try {
    return await readActiveSetup(c.agentAdmin, c.userId, c.agentId);
  } catch (err) {
    return failRead(c.res, err);
  }
}

async function stateOf(c: Ctx, active: ActiveSetup): Promise<AgentSetupState> {
  const { setup, version: definitionVersion } = active;
  const builtins = allSetups(c.deps);
  const { userId, agentId } = c;
  return withUserContext(c.deps.pool, userId, async (client) => {
    const known = setup && (await resolveSetup(client, setup.key, builtins));
    const skills = known?.skills ?? [];
    const stale = await staleSetupSkills(client, userId, agentId, skills);
    const staleSkills = visibleSkillKeys(c.deps, stale);
    if (setup === undefined) {
      const title = builtins.find((s) => s.key === GENERAL_SETUP_KEY)?.title ?? GENERAL_TITLE;
      const general = { key: null, title, subAgents: true, added: [], pendingSkills: [] };
      return { ...general, staleSkills, definitionVersion };
    }
    const { key, sub_agents: subAgents, added } = setup;
    const shown = visibleSkillKeys(c.deps, skills);
    const pendingSkills = await pendingSetupSkills(client, userId, agentId, shown);
    const title = known?.title ?? key;
    return { key, title, subAgents, added, pendingSkills, staleSkills, definitionVersion };
  });
}

async function getSetup(c: Ctx): Promise<void> {
  const active = await ownedActive(c);
  if (active !== undefined) sendJson(c.res, HTTP_OK, await stateOf(c, active));
}

function queryParam(req: IncomingMessage, name: string): string | null {
  return new URL(req.url ?? '/', URL_BASE).searchParams.get(name);
}

function targetOf(setup: ResolvedSetup): { tools: readonly AgentToolGrant[] } | undefined {
  return setup.tools === 'user-defaults' ? undefined : { tools: setup.tools };
}

function skillChanges(
  rows: Awaited<ReturnType<typeof skillSettingRows>>,
  skills: readonly string[],
): Pick<SetupPreview, 'skillsOn' | 'skillsOff'> {
  const agentRows = rows.filter((r) => r.agentId !== null);
  const userSet = new Set(agentRows.filter((r) => r.source === 'user').map((r) => r.key));
  const fromSetup = agentRows.filter((r) => r.source === 'setup').map((r) => r.key);
  return {
    skillsOn: skills.filter((k) => !userSet.has(k)),
    skillsOff: fromSetup.filter((k) => !skills.includes(k)),
  };
}

async function previewSetup(c: Ctx): Promise<void> {
  const key = queryParam(c.req, 'key');
  if (key === null || !SETUP_KEY_PATTERN.test(key)) {
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_key', 'key must be a setup key');
  }
  const active = await ownedActive(c);
  if (active === undefined) return;
  const { target, rows } = await withUserContext(c.deps.pool, c.userId, async (client) => ({
    target: await resolveSetup(client, key, listedSetups(c.deps)),
    rows: await skillSettingRows(client, c.userId, c.agentId),
  }));
  if (target === undefined) return unknownSetup(c.res);
  const next = switchSetup(active.tools, active.setup, targetOf(target));
  const body: SetupPreview = {
    key,
    adds: next.added,
    removes: next.removed,
    ...skillChanges(visibleSkills(c.deps, rows), visibleSkillKeys(c.deps, target.skills)),
    subAgents: target.subAgents,
    definitionVersion: active.version,
  };
  sendJson(c.res, HTTP_OK, body);
}

interface Change {
  expectedVersion: number;
  target: ResolvedSetup | undefined;
  validateWith: Client<typeof ToolAdmin> | undefined;
}

function setupInit(target: ResolvedSetup | undefined, added: readonly SetupAddition[]) {
  if (target === undefined) return undefined;
  return {
    key: target.key,
    subAgents: target.subAgents,
    added: added.map((a) => ({ toolId: a.tool_id, actions: a.actions })),
  };
}

async function skillRowsWritten(c: Ctx): Promise<boolean> {
  const { deps, agentAdmin, userId, agentId } = c;
  try {
    await writeSetupSkillRows({ ...deps, agentAdmin }, userId, agentId, allSetups(deps));
    return true;
  } catch (err) {
    deps.logger?.warn({ agentId, err: String(err) }, 'setup skill rows not written');
    const message = 'the setup was saved but its skills were not; apply it again';
    sendError(c.res, HTTP_BAD_GATEWAY, 'setup_skills_failed', message);
    return false;
  }
}

async function registrySaved(c: Ctx, change: Change, next: SetupSwitch): Promise<boolean> {
  const { userId, agentId, res } = c;
  const tools = next.tools.map((t) => {
    return { toolId: t.tool_id, version: t.version, actions: t.actions };
  });
  const setup = setupInit(change.target, next.added);
  const { expectedVersion } = change;
  try {
    await c.agentAdmin.setAgentSetup({ userId, agentId, expectedVersion, tools, setup });
    return true;
  } catch (err) {
    await failRegistry({ deps: c.deps, userId, agentId, res }, err);
    return false;
  }
}

function addedGrants(next: SetupSwitch): AgentToolGrant[] {
  const ids = new Set(next.added.map((a) => a.tool_id));
  return next.tools.filter((t) => ids.has(t.tool_id));
}

async function applyChange(c: Ctx, change: Change): Promise<void> {
  const { userId, agentId, res } = c;
  const { target, validateWith } = change;
  const active = await ownedActive(c);
  if (active === undefined) return;
  const next = switchSetup(active.tools, active.setup, target && targetOf(target));
  if (!flaggedToolsAllowed(c.deps, active.tools, next.tools, res)) return;
  if (!actionsWithinLimit(next.tools, active.tools, res)) return;
  if (validateWith && !(await grantsValid(validateWith, userId, addedGrants(next), res))) return;
  if (!(await registrySaved(c, change, next)) || !(await skillRowsWritten(c))) return;
  await defaultDevGate(c.deps, userId, agentId, target?.key);
  try {
    const saved = await readActiveSetup(c.agentAdmin, userId, agentId);
    sendJson(res, HTTP_OK, await stateOf(c, saved));
  } catch (err) {
    failRead(res, err);
  }
}

async function putSetup(c: Ctx): Promise<void> {
  const { deps, userId, res } = c;
  if (deps.toolAdmin === undefined) return unavailable(res, 'tool_admin_unavailable');
  const raw = await readJsonOr413(c.req, res, MAX_BODY_BYTES);
  if (raw === null) return;
  const body = parseBody(PutAgentSetup, raw, res);
  if (body === undefined) return;
  const target = await withUserContext(deps.pool, userId, (client) =>
    resolveSetup(client, body.key, listedSetups(deps)),
  );
  if (target === undefined) return unknownSetup(res);
  await applyChange(c, {
    expectedVersion: body.expected_version,
    target: target.key === GENERAL_SETUP_KEY ? undefined : target,
    validateWith: deps.toolAdmin,
  });
}

async function deleteSetup(c: Ctx): Promise<void> {
  const raw = queryParam(c.req, 'expected_version') ?? '';
  const expectedVersion = VERSION.test(raw) ? Number(raw) : 0;
  if (expectedVersion < 1 || expectedVersion > AGENT_TOOLS_MAX_VERSION) {
    const message = 'expected_version must be a positive integer';
    return sendError(c.res, HTTP_BAD_REQUEST, 'invalid_expected_version', message);
  }
  await applyChange(c, { expectedVersion, target: undefined, validateWith: undefined });
}

export function dispatchAgentSetup(
  deps: SetupDeps,
  userId: string,
  req: IncomingMessage,
  path: string,
  res: ServerResponse,
): Promise<void> | null {
  if (!isAgentSetupRoute(req.method, path)) return null;
  const preview = AGENT_SETUP_PREVIEW_PATH.exec(path)?.[1];
  const agentId = preview ?? AGENT_SETUP_PATH.exec(path)?.[1] ?? '';
  const { agentAdmin } = deps;
  if (agentAdmin === undefined) return Promise.resolve(unavailable(res, 'agent_admin_unavailable'));
  if (!ULID.test(agentId)) {
    return Promise.resolve(sendError(res, HTTP_BAD_REQUEST, 'invalid_id', 'invalid agent id'));
  }
  const c = { deps, agentAdmin, userId, agentId, req, res };
  if (preview !== undefined) return previewSetup(c);
  if (req.method === 'PUT') return putSetup(c);
  return req.method === 'DELETE' ? deleteSetup(c) : getSetup(c);
}
